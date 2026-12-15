/** Authenticate a stopped market setup using only its journal and finalized history. */
import { z } from "zod";
import { isDeepStrictEqual as equal } from "node:util";
import {
  HashSchema,
  PositiveU64Schema,
  type DevnetConfig,
} from "@foliocash/contracts";
import {
  buildTransaction,
  decodeTransaction,
  DevnetRpc,
  verifyLookupTableAccount,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { costsSchema, expectedPrefix, expectedSteps } from "./audit";
import { bootstrapStepNames, requireLaunchEvidence } from "./bootstrap-guards";
import {
  budgetFor,
  checkOperatorPins,
  identities,
  reviewedLaunchInput,
  type LaunchInput,
} from "./input";
import { BootstrapJournal } from "./journal";
import { lookupSlot } from "./registry";
import {
  readExtensionArchive,
  verifyExtensionArchive,
  requireReplacementSlot,
  extensionName,
} from "./extension-archive";
import { setupEffects, setupReceipt } from "./receipt";

const payerEntry = z.object({
  signature: z.string(),
  slot: PositiveU64Schema,
  confirmationStatus: z.literal("finalized"),
  err: z.unknown(),
});

type Reader = Pick<DevnetRpc, "assertDevnet" | "request" | "getAccount">;
function snapshot(path: string, x: LaunchInput, max: bigint) {
  const journal = new BootstrapJournal(path, x, max, "audit");
  try {
    return journal.db
      .transaction(() => {
        const names = bootstrapStepNames();
        journal.checkSequence(names, true);
        requireLaunchEvidence(journal);
        const rows = journal.summary().map(({ name }) => journal.get(name)!);
        if (!rows.length) throw Error("No signed setup steps");
        return {
          names,
          rows,
          archive: readExtensionArchive(journal),
          costs: costsSchema.parse(journal.value("costs")),
        };
      })
      .deferred();
  } finally {
    journal.close();
  }
}

async function reconstruct(
  rpc: Reader,
  x: LaunchInput,
  { rows, costs }: ReturnType<typeof snapshot>,
) {
  const { registry } = await identities(x);
  const config: DevnetConfig = {
    genesisHash: x.genesisHash,
    registry,
    planner: x.planner,
  };
  const budget = budgetFor(x, registry, costs);
  const create = rows.find((row) => row.name === "lookup-create");
  const slot = create && lookupSlot(create.bytes);
  const prefix = await expectedPrefix(x, config, costs, budget, slot);
  if (rows.at(-1)?.name !== "registry") return prefix.steps;
  const address = prefix.lookupTable?.toBase58();
  const freeze = rows.find((row) => row.name === "lookup-freeze");
  if (!slot || !address || !freeze?.slot) throw Error("Missing table history");
  const account = await rpc.getAccount(address, {
    commitment: "finalized",
    minContextSlot: freeze.slot,
  });
  if (!account) throw Error("Missing finalized lookup table");
  const table = verifyLookupTableAccount(account, address, prefix.keys);
  config.registry = {
    ...registry,
    clientMetadata: { lookupTableAddress: address },
  };
  return expectedSteps(x, config, costs, budget, slot, table);
}

export async function auditBootstrapHistory(
  rpc: Reader,
  path: string,
  input: LaunchInput,
  inputHash: string,
  max: bigint,
) {
  const x = reviewedLaunchInput(input, inputHash);
  const journal = snapshot(path, x, max);
  const { names, rows, costs } = journal;
  await rpc.assertDevnet();
  const plans = await reconstruct(rpc, x, journal);
  const retired = await verifyExtensionArchive(rpc, journal.archive, rows);
  const verified: {
    name: string;
    signature: string;
    slot: string;
    feeLamports: string;
    debitLamports: string;
  }[] = [];
  let fees = 0n,
    total = 0n,
    previousSlot = 0n;
  const effects = setupEffects(costs.baseFee);
  const receipts: { signature: string; slot: string; err: unknown }[] = [];
  const summary = async () => {
    // A stale copy can omit a newer transaction or an intervening signature
    // even if the current wallet balance agrees. Bound the result to this read.
    if (receipts.length) {
      const recent = z
        .array(payerEntry)
        .length(receipts.length)
        .parse(
          await rpc.request("getSignaturesForAddress", [
            x.bootstrapAuthority,
            {
              commitment: "finalized",
              minContextSlot: previousSlot,
              limit: receipts.length,
            },
          ]),
        );
      if (
        !recent.every((entry, i) => {
          const row = receipts[receipts.length - 1 - i];
          return (
            entry.signature === row.signature &&
            entry.slot === row.slot &&
            equal(entry.err, row.err)
          );
        })
      )
        throw Error("Setup payer history differs from journal");
    }
    if (!equal(snapshot(path, x, max), journal))
      throw Error("Setup journal changed during audit");
    return {
      verified,
      expectedSteps: names.length,
      retiredExtension: retired ?? null,
      checkedThroughSlot: receipts.at(-1)?.slot ?? null,
      observedDebitLamports: String(total),
      observedFeesLamports: String(fees),
      reservedLamports: String(rows.reduce((s, r) => s + BigInt(r.cost), 0n)),
      limitLamports: String(max),
    };
  };
  for (const row of rows) {
    const plan = plans.get(row.name);
    if (!plan) throw Error("Unknown setup step");
    const message = buildTransaction({
      ...plan,
      feePayer: x.bootstrapAuthority,
      blockhash: decodeTransaction(row.bytes).message.recentBlockhash,
      computeUnitLimit: 1_400_000,
      priorityFeeMicroLamports: 0n,
    }).message;
    if (
      (await verifySignedTransaction(row.bytes, message.serialize())) !==
      row.signature
    )
      throw Error("Setup transaction differs from journal");
    const raw = await rpc.request("getTransaction", [
      row.signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]);
    if (raw === null && row.slot === null)
      return {
        ...(await summary()),
        status: "unknown" as const,
        step: row.name,
        unresolved: row.signature,
        recordedLastValidBlockHeight: row.last_height,
      };
    const { slot, transaction, meta } = setupReceipt.parse(raw);
    const failed = meta.err !== null;
    if (row.name === extensionName && journal.archive)
      requireReplacementSlot(journal.archive, slot);
    if (
      transaction[0] !== Buffer.from(row.bytes).toString("base64") ||
      BigInt(slot) <= previousSlot ||
      (row.slot !== null &&
        (row.slot !== slot || (row.state === "failed") !== failed))
    )
      throw Error("Conflicting setup receipt");
    const { fee, debit } = effects(row, message, plan, meta);
    receipts.push({ signature: row.signature, slot, err: meta.err });
    total += debit;
    fees += fee;
    previousSlot = BigInt(slot);
    if (failed) {
      return {
        ...(await summary()),
        status: "failed" as const,
        step: row.name,
        signature: row.signature,
        slot,
      };
    }
    verified.push({
      name: row.name,
      slot,
      signature: row.signature,
      feeLamports: meta.fee,
      debitLamports: String(debit),
    });
  }
  const checked = await summary();
  return verified.length === names.length
    ? { ...checked, status: "finalized" as const }
    : {
        ...checked,
        status: "partial" as const,
        nextStep: names[verified.length],
      };
}

export function auditOptions(args: string[]) {
  const argv = args[0] === "--" ? args.slice(1) : args;
  if (
    argv.length !== 4 ||
    argv[0] !== "--input-sha256" ||
    argv[2] !== "--max-lamports"
  )
    throw Error("Expected input digest and debit ceiling");
  return {
    hash: HashSchema.parse(argv[1]),
    max: BigInt(PositiveU64Schema.parse(argv[3])),
  };
}
if (import.meta.main) {
  try {
    const { hash, max } = auditOptions(process.argv.slice(2));
    const x = reviewedLaunchInput(
      await Bun.file(
        process.env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ??
          "config/launch-input.json",
      ).json(),
      hash,
    );
    checkOperatorPins(x, process.env);
    const history = await auditBootstrapHistory(
      new DevnetRpc(process.env.SOLANA_RPC_URL ?? ""),
      ".local/bootstrap-" + x.programAddress + ".sqlite",
      x,
      hash,
      max,
    );
    console.log(
      JSON.stringify(
        {
          mode: "audit",
          network: "devnet",
          signed: false,
          submitted: false,
          observedAt: new Date().toISOString(),
          programAddress: x.programAddress,
          launchInputSha256: hash,
          history,
        },
        null,
        2,
      ),
    );
    if (history.status !== "finalized") process.exitCode = 1;
  } catch {
    console.error(
      "Market history unavailable or inconsistent. Check approved input, limit, original journal and finalized RPC history. No signature or broadcast attempted.",
    );
    process.exitCode = 1;
  }
}
