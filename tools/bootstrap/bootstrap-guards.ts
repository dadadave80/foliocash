import { PublicKey, type Keypair } from "@solana/web3.js";
import { PositiveU64Schema, registryRoles } from "@foliocash/contracts";
import { validateMint, type DevnetRpc } from "@foliocash/sdk";
import { isDeepStrictEqual } from "node:util";
import { nativeBalance } from "../../apps/worker/src/chain";
import { identities, InputSchema, type LaunchInput } from "./input";
import { costsSchema } from "./audit";
import {
  checkTableState,
  extensionName,
  readExtensionArchive,
  requireReplacementSlot,
  verifyExtensionArchive,
} from "./extension-archive";
import { Operator, type BootstrapJournal, type BuildStep } from "./journal";
import { deriveMint } from "./mints";

const steps = [
  ...[0, 1, 2, 3].flatMap((i) => ["mint-" + i, "supply-" + i]),
  "pool-0",
  "pool-1",
  "pool-2",
  "prefund",
  ...[0, 1, 2, 3].map((i) => "revoke-" + i),
  "lookup-create",
  "lookup-extend-0",
  "lookup-extend-16",
  "lookup-freeze",
  "registry",
];
export const bootstrapStepNames = () => steps.slice();
type Reader = Pick<DevnetRpc, "getMultipleAccounts" | "request">;
type Row = ReturnType<BootstrapJournal["summary"]>[number];

// A resumed launch must not replace the original benchmark or capacity study
// with a new observation after the corresponding signatures have been made.
export function requireLaunchEvidence(
  journal: Pick<BootstrapJournal, "get" | "value">,
) {
  if (
    (journal.get("mint-0") &&
      ["costs", "feeConfig", "benchmarks"].some(
        (key) => !journal.value(key),
      )) ||
    (journal.get("prefund") && !journal.value("launchCapacity"))
  )
    throw Error("Missing original launch evidence. Reconcile the journal.");
}

async function history(
  rpc: Reader,
  address: string,
  slot: string,
  limit: number,
) {
  const rows = await rpc.request("getSignaturesForAddress", [
    address,
    { commitment: "confirmed", minContextSlot: BigInt(slot), limit },
  ]);
  if (!Array.isArray(rows) || rows.length > limit)
    throw Error("Invalid launch account history");
  return rows;
}

function matches(entry: unknown, row: Row) {
  return (
    !!entry &&
    typeof entry === "object" &&
    "signature" in entry &&
    entry.signature === row.signature &&
    "slot" in entry &&
    entry.slot === row.slot &&
    "err" in entry &&
    entry.err === null
  );
}

async function unusedDestinations(
  rpc: Reader,
  x: LaunchInput,
  slot: string,
  prior: Row[],
) {
  // The grant owner can occur as a read-only ATA owner on the three initial
  // source allocations. No other activity is expected before native funding.
  const allowed = prior.filter((row) => /^supply-[012]$/.test(row.name));
  const grants = await history(rpc, x.grantTreasury, slot, allowed.length + 1);
  for (const entry of grants) {
    const index = allowed.findIndex((row) => matches(entry, row));
    if (index < 0) throw Error("Unexpected grant treasury history");
    allowed.splice(index, 1);
  }
  if ((await history(rpc, x.relayer, slot, 1)).length)
    throw Error("Unexpected relayer history");
}

/** Run only when signing or broadcasting. A reconciled prior signature must
 * still be readable after it has changed the mint or recipient balances. */
export async function guardBootstrapStep(
  rpc: Reader,
  journal: Pick<BootstrapJournal, "checkSequence" | "summary">,
  x: LaunchInput,
  name: string,
) {
  journal.checkSequence(steps);
  // checkSequence permits only a single pending row at the end.
  const prior = journal.summary().filter((row) => row.state === "finalized");
  if (steps[prior.length] !== name)
    throw Error("Unexpected next bootstrap step");
  if (!prior.length) return;
  let slot = PositiveU64Schema.parse(prior.at(-1)!.slot);
  const supply = /^supply-([0-3])$/.exec(name);
  if (supply || name === "prefund") {
    const asset =
      supply &&
      (await deriveMint(
        x.programAddress,
        new PublicKey(x.mintAuthority),
        Number(supply[1]),
      ));
    const addresses = asset
      ? [asset.mint.toBase58()]
      : [x.grantTreasury, x.relayer];
    for (const commitment of ["finalized", "confirmed"] as const) {
      const { accounts, contextSlot } = await rpc.getMultipleAccounts(
        addresses,
        { commitment, minContextSlot: slot },
      );
      if (
        accounts.length !== addresses.length ||
        BigInt(PositiveU64Schema.parse(contextSlot)) < BigInt(slot) ||
        accounts.some((a) => a && a.contextSlot !== contextSlot)
      )
        throw Error("Missing or stale launch accounts");
      slot = contextSlot;
      if (supply) {
        const mint = accounts[0] && validateMint(accounts[0], addresses[0]);
        if (mint?.supply !== "0" || mint.mintAuthority !== x.mintAuthority)
          throw Error("Expected an unissued mint with the original authority");
      } else if (
        accounts.some((a, i) => nativeBalance(a, addresses[i]) !== "0")
      )
        throw Error("Expected unused fee-payer wallets");
    }
    if (!supply) await unusedDestinations(rpc, x, slot, prior);
  }
  // Every step pays fees with the dedicated bootstrap wallet, including
  // liquidity-cosigned pool creation. Reject a restored older journal before
  // repeating a transfer, mint, slot-derived lookup creation or append.
  const recent = await history(rpc, x.bootstrapAuthority, slot, prior.length);
  if (
    recent.length !== prior.length ||
    !prior.reverse().every((row, i) => matches(recent[i], row))
  )
    throw Error("Bootstrap payer history differs from the journal");
}

export class BootstrapOperator extends Operator {
  private readonly input: LaunchInput;
  constructor(
    rpc: DevnetRpc,
    journal: BootstrapJournal,
    payer: Keypair,
    input: LaunchInput,
  ) {
    // Retry a dropped packet only with the original signed bytes. All
    // issuer, payer-history and destination checks also run on the retry.
    super(
      rpc,
      journal,
      payer,
      async (row, landed) => {
        if (row.name !== extensionName) return;
        const a = readExtensionArchive(journal);
        if (a) {
          if (a.replacement !== row.signature)
            throw Error("Unexpected first extension identity");
          requireReplacementSlot(a, (landed as { slot: unknown }).slot);
        }
      },
      true,
    );
    this.input = InputSchema.parse(input);
    if (payer.publicKey.toBase58() !== this.input.bootstrapAuthority)
      throw Error("Bootstrap fee payer mismatch");
    journal.checkSequence(steps);
  }

  override async perform(
    name: string,
    input: BuildStep,
    extra: Keypair[] = [],
    beforeSigningOrBroadcast?: Parameters<Operator["perform"]>[3],
  ) {
    const j = this.journal;
    const a = readExtensionArchive(j);
    const first = name === extensionName;
    if (a && first)
      await verifyExtensionArchive(
        this.rpc,
        a,
        j.summary().map((r) => j.get(r.name)!),
      );
    return super.perform(
      name,
      input,
      extra,
      async (debit, message) => {
        await guardBootstrapStep(this.rpc, this.journal, this.input, name);
        if (a && (first || name === "lookup-extend-16")) {
          const { registry } = await identities(this.input);
          const active = j.get(extensionName);
          if (
            active?.signature !== a.replacement ||
            (!first && (!active.slot || active.state !== "finalized"))
          )
            throw Error("Lost recorded first extension");
          const cost = first ? 0n : BigInt(a.cost);
          const fee = first
            ? 0n
            : BigInt(costsSchema.parse(j.value("costs")).baseFee);
          await checkTableState(
            this.rpc,
            {
              authority: this.input.bootstrapAuthority,
              table: a.table,
              registry: registry.address,
              payerLamports: String(BigInt(a.configured.payerLamports) - cost),
              tableLamports: String(
                BigInt(a.configured.tableLamports) + cost - fee,
              ),
            },
            first
              ? a.replacementContextSlot
              : String(BigInt(active.slot!) + 1n),
            first ? "confirmed" : "finalized",
            first
              ? []
              : [registry.address, ...registryRoles(registry)].slice(0, 16),
          );
        }
        await beforeSigningOrBroadcast?.(debit, message);
        if (
          !isDeepStrictEqual(a, readExtensionArchive(j)) ||
          (a && j.get(extensionName)?.signature !== a.replacement)
        )
          throw Error("Extension archive changed during setup");
      },
      a && first
        ? { signature: a.replacement, minContextSlot: a.replacementContextSlot }
        : undefined,
    );
  }
}
