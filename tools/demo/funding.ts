/** One reserve-signed transfer for the isolated local demo. Never funds the hosted wallets. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction,
} from "@solana/spl-token";
import { z } from "zod";
import {
  AddressSchema,
  LaunchBudgetSchema,
  PositiveU64Schema,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  U64Schema,
  distinct,
  registryRoles,
  type AccountRead,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  buildTransaction,
  decodeTransaction,
  deriveAta,
  isTransactionFailure,
  validateTokenAccount,
  verifyRegistry,
  verifySignedTransaction,
  type DevnetRpc,
} from "@foliocash/sdk";
import { manifestHash } from "@foliocash/service-auth";
import { feeFor, nativeBalance } from "../../apps/worker/src/chain";
import type { Launch } from "../../apps/worker/src/launch";
import { costsSchema, verifyTerms } from "../bootstrap/audit";
import { InputSchema, launchInputSha256 } from "../bootstrap/input";
import { BootstrapJournal, Operator, operatorKey } from "../bootstrap/journal";

const step = "demo-funding-v1";
const cap = 15_933_063n;
const computeUnitLimit = 400_000;

// The caller supplies the original authenticated launch, never an amended manifest.
async function proposal(launch: Launch, sender: string, budget: LaunchBudget) {
  const input = InputSchema.parse(
    await Bun.file("config/launch-input.json").json(),
  );
  const { report, config, budget: original } = launch;
  const costs = costsSchema.parse(report.costs);
  verifyTerms(input, config, costs, original);
  const registry = verifyRegistry(config.registry);
  const parsed = LaunchBudgetSchema.parse(budget);
  const { grantTreasury, relayer } = parsed;
  if (
    sender !== input.testReserveOwner ||
    report.inputHash !== launchInputSha256(input) ||
    report.genesisHash !== input.genesisHash ||
    report.configHash !== manifestHash(config) ||
    report.budgetHash !== manifestHash(original) ||
    report.registryHash !== registry.registryHash ||
    !equal(parsed, {
      ...original,
      grantTreasury,
      relayer,
      claimLimit: "1",
      grantBudgetLamports: "12975438",
      relayerBudgetLamports: "30000",
      sourceBudgets: original.sourceAmounts,
    })
  )
    throw Error(
      "Demo funding differs from the signed launch or one-claim budget",
    );
  const sources = registry.sources.map(({ mint }, i) => ({
    mint,
    amount: parsed.sourceAmounts[i],
    decimals: 6,
    source: deriveAta(sender, mint),
    destination: deriveAta(grantTreasury, mint),
  }));
  const addresses = [
    sender,
    grantTreasury,
    relayer,
    ...sources.map((s) => s.source),
    ...sources.map((s) => s.destination),
  ];
  if (
    !PublicKey.isOnCurve(grantTreasury) ||
    !PublicKey.isOnCurve(relayer) ||
    !distinct([
      ...addresses,
      ...registryRoles(registry),
      registry.address,
      registry.programAddress,
      AddressSchema.parse(registry.clientMetadata?.lookupTableAddress),
      input.grantTreasury,
      input.relayer,
      input.planner,
      input.bootstrapAuthority,
      input.mintAuthority,
      input.upgradeAuthority,
      input.liquidityAuthority,
    ])
  )
    throw Error("Demo wallets must be fresh, distinct signer identities");

  const transfers = [
    {
      address: grantTreasury,
      lamports: String(
        BigInt(parsed.grantBudgetLamports) + BigInt(costs.walletRent),
      ),
    },
    {
      address: relayer,
      lamports: String(
        BigInt(parsed.relayerBudgetLamports) + BigInt(costs.walletRent),
      ),
    },
  ];
  const total = transfers.reduce(
    (n, t) => n + BigInt(t.lamports),
    3n * BigInt(costs.ata) + BigInt(costs.baseFee),
  );
  if (
    total !== cap ||
    costs.baseFee !== "5000" ||
    costs.walletRent !== "329600" ||
    costs.ata !== "754475" ||
    costs.mandate !== "1328700"
  )
    throw Error("Unexpected demo costs");
  const terms = {
    purpose: step,
    genesisHash: input.genesisHash,
    launchSha256: manifestHash(report),
    budgetSha256: manifestHash(parsed),
    sender,
    grantTreasury,
    relayer,
    transfers,
    sources,
    feeLamports: costs.baseFee,
    ataRentLamports: costs.ata,
    walletRentLamports: costs.walletRent,
    maxLamports: String(cap),
    computeUnitLimit,
    priorityFeeMicroLamports: "0",
  };
  const payer = new PublicKey(sender);
  const build = {
    computeUnitLimit,
    priorityFeeMicroLamports: 0n,
    instructions: [
      ...transfers.map((t) =>
        SystemProgram.transfer({
          fromPubkey: payer,
          toPubkey: new PublicKey(t.address),
          lamports: BigInt(t.lamports),
        }),
      ),
      ...sources.flatMap((s) => {
        const mint = new PublicKey(s.mint),
          destination = new PublicKey(s.destination);
        return [
          // Non-idempotent so an already funded treasury cannot be paid twice.
          createAssociatedTokenAccountInstruction(
            payer,
            destination,
            new PublicKey(grantTreasury),
            mint,
          ),
          createTransferCheckedInstruction(
            new PublicKey(s.source),
            mint,
            destination,
            payer,
            BigInt(s.amount),
            s.decimals,
          ),
        ];
      }),
    ],
  };
  // Pin every instruction and account in the approval, excluding only the
  // short-lived blockhash. This zero-hash template is never signed or sent.
  const template = buildTransaction({
    ...build,
    feePayer: sender,
    blockhash: SYSTEM_PROGRAM,
  });
  const intent = {
    ...terms,
    messageTemplateSha256: createHash("sha256")
      .update(template.message.serialize())
      .digest("hex"),
  };
  return {
    intent,
    build,
    addresses,
    costs,
    approvalSha256: manifestHash(intent),
  };
}
type Proposal = Awaited<ReturnType<typeof proposal>>;
type Snapshot = ({ lamports: string; amount?: string } | null)[];
type Bank = { contextSlot: string; accounts: (AccountRead | null)[] };

function checkTemplate(p: Proposal, bytes: Uint8Array) {
  // Normalize a detached copy. The signed bytes always keep their real blockhash.
  const { message } = decodeTransaction(bytes);
  message.recentBlockhash = SYSTEM_PROGRAM;
  const hash = createHash("sha256").update(message.serialize()).digest("hex");
  if (hash !== p.intent.messageTemplateSha256)
    throw Error("Funding message differs from the approved template");
}

// One bank read covers the three wallets, three reserve ATAs and three new ATAs.
function snapshot(p: Proposal, bank: Bank, minimum: string): Snapshot {
  if (
    bank.accounts.length !== p.addresses.length ||
    BigInt(PositiveU64Schema.parse(bank.contextSlot)) < BigInt(minimum)
  )
    throw Error("Incomplete or stale funding bank");
  return bank.accounts.map((account, i) => {
    if (!account) return null;
    if (account.contextSlot !== bank.contextSlot)
      throw Error("Mixed funding slots");
    const address = p.addresses[i];
    if (i < 3) return { lamports: nativeBalance(account, address) };
    const lamports = U64Schema.parse(account.lamports);
    if (BigInt(lamports) < BigInt(p.costs.ata))
      throw Error("Underfunded token account");
    const { amount } = validateTokenAccount(account, {
      address,
      mint: p.intent.sources[i % 3].mint,
      authority: i < 6 ? p.intent.sender : p.intent.grantTreasury,
    });
    return { lamports, amount };
  });
}

async function unused(
  rpc: DevnetRpc,
  p: Proposal,
  commitment: "confirmed" | "finalized",
  slot: string,
) {
  for (const { address } of p.intent.transfers) {
    const rows = await rpc.request("getSignaturesForAddress", [
      address,
      { commitment, minContextSlot: BigInt(slot), limit: 1 },
    ]);
    if (!Array.isArray(rows) || rows.length)
      throw Error("Demo wallet history is missing or nonempty");
  }
  for (const [size, expected] of [
    [0, p.costs.walletRent],
    [165, p.costs.ata],
    [388, p.costs.mandate],
  ] as const) {
    const rent = await rpc.request("getMinimumBalanceForRentExemption", [
      size,
      { commitment },
    ]);
    if (rent !== expected) throw Error("Demo rent changed");
  }
}

async function opening(rpc: DevnetRpc, p: Proposal) {
  await rpc.assertDevnet();
  const bank = await rpc.getMultipleAccounts(p.addresses, {
    commitment: "finalized",
  });
  const before = snapshot(p, bank, p.costs.contextSlot);
  if (before[1] || before[2] || before.slice(6).some(Boolean))
    throw Error("Demo destinations already exist");
  const remainder = BigInt(before[0]?.lamports ?? "0") - cap;
  if (remainder < BigInt(p.costs.walletRent))
    throw Error("Insufficient reserve including retained rent");
  const after: Snapshot = [
    { lamports: String(remainder) },
    ...p.intent.transfers.map((t) => ({ lamports: t.lamports })),
    ...p.intent.sources.map((s, i) => {
      const account = before[3 + i];
      if (!account?.amount || BigInt(account.amount) < BigInt(s.amount))
        throw Error("Insufficient reserve tokens");
      return {
        lamports: account.lamports,
        amount: String(BigInt(account.amount) - BigInt(s.amount)),
      };
    }),
    ...p.intent.sources.map((s) => ({
      lamports: p.costs.ata,
      amount: s.amount,
    })),
  ];
  await unused(rpc, p, "finalized", bank.contextSlot);
  return { before, after, slot: bank.contextSlot };
}
type Opening = Awaited<ReturnType<typeof opening>>;

async function simulate(
  rpc: DevnetRpc,
  p: Proposal,
  first: Opening,
  bytes: Uint8Array,
  signed: boolean,
  minimum = first.slot,
) {
  checkTemplate(p, bytes);
  const { message } = decodeTransaction(bytes);
  if (
    message.header.numRequiredSignatures !== 1 ||
    String(await feeFor(rpc, message.serialize())) !== p.costs.baseFee
  )
    throw Error("Demo funding fee changed");
  const stable = async (minContextSlot: string) => {
    const bank = await rpc.getMultipleAccounts(p.addresses, {
      commitment: "confirmed",
      minContextSlot,
    });
    if (!equal(snapshot(p, bank, minContextSlot), first.before))
      throw Error("Funding accounts changed");
    return bank.contextSlot;
  };
  const minContextSlot = await stable(
    BigInt(minimum) > BigInt(first.slot) ? minimum : first.slot,
  );
  await unused(rpc, p, "confirmed", minContextSlot);
  const sim = await rpc.simulate(bytes, {
    sigVerify: signed,
    accounts: p.addresses,
    minContextSlot,
  });
  if (
    sim.err !== null ||
    !sim.accounts ||
    !equal(
      snapshot(
        p,
        { accounts: sim.accounts, contextSlot: sim.contextSlot },
        minContextSlot,
      ),
      first.after,
    )
  )
    throw Error("Unexpected demo funding simulation");
  await stable(sim.contextSlot);
  if (signed) checkTemplate(p, bytes);
  return {
    ...p.intent,
    approvalSha256: p.approvalSha256,
    transactionBytes: bytes.length,
    simulationSlot: sim.contextSlot,
    unitsConsumed: sim.unitsConsumed,
    reserveAfterLamports: first.after[0]!.lamports,
  };
}

const tokenRow = z.object({
  accountIndex: U64Schema,
  owner: AddressSchema,
  mint: AddressSchema,
  programId: z.literal(TOKEN_PROGRAM),
  uiTokenAmount: z.object({ amount: U64Schema, decimals: z.literal("6") }),
});
// Operator verifies the exact signed bytes and finalized slot before this callback.
async function verifyEffects(
  rpc: DevnetRpc,
  p: Proposal,
  first: Opening,
  bytes: Uint8Array,
  receipt: unknown,
  minimum: string,
) {
  const { message } = decodeTransaction(bytes);
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  const { slot, meta } = z
    .object({
      slot: PositiveU64Schema,
      meta: z.object({
        err: z.unknown(),
        status: z.unknown().optional(),
        loadedAddresses: z
          .strictObject({ writable: z.tuple([]), readonly: z.tuple([]) })
          .optional(),
        fee: z.literal(p.costs.baseFee),
        preBalances: z.array(U64Schema).length(keys.length),
        postBalances: z.array(U64Schema).length(keys.length),
        preTokenBalances: z.array(tokenRow).length(3),
        postTokenBalances: z.array(tokenRow),
      }),
    })
    .parse(receipt);
  if (BigInt(slot) < BigInt(minimum))
    throw Error("Stale finalized funding slot");
  const failed = meta.err !== null;
  if (
    (failed &&
      !isTransactionFailure(
        meta.err,
        message.compiledInstructions.length,
        keys.length,
      )) ||
    (meta.status !== undefined &&
      !equal(meta.status, failed ? { Err: meta.err } : { Ok: null })) ||
    meta.postTokenBalances.length !== (failed ? 3 : 6)
  )
    throw Error("Inconsistent finalized funding result");
  // A rejection may consume only the fee. Anything else stays unresolved.
  const after = failed
    ? [
        {
          lamports: String(
            BigInt(first.before[0]!.lamports) - BigInt(p.costs.baseFee),
          ),
        },
        ...first.before.slice(1),
      ]
    : first.after;
  for (const [i, key] of keys.entries()) {
    const j = p.addresses.indexOf(key);
    if (j < 0 && meta.preBalances[i] !== meta.postBalances[i])
      throw Error("Unexpected funding account change");
  }
  for (const [state, native, tokens] of [
    [first.before, meta.preBalances, meta.preTokenBalances],
    [after, meta.postBalances, meta.postTokenBalances],
  ] as const) {
    for (const [j, address] of p.addresses.entries()) {
      const i = keys.indexOf(address);
      const account = state[j];
      if (native[i] !== (account?.lamports ?? "0"))
        throw Error("Unexpected finalized funding balance");
      if (!account?.amount) continue;
      const row = tokens.find((t) => t.accountIndex === String(i));
      if (
        row?.mint !== p.intent.sources[j % 3].mint ||
        row.owner !== (j < 6 ? p.intent.sender : p.intent.grantTreasury) ||
        row.uiTokenAmount.amount !== account.amount
      )
        throw Error("Unexpected finalized funding tokens");
    }
  }
  const bank = await rpc.getMultipleAccounts(p.addresses, {
    commitment: "finalized",
    minContextSlot: slot,
  });
  if (!equal(snapshot(p, bank, slot), after))
    throw Error("Finalized funding readback disagrees");
  return { slot, failed };
}

export async function planDemoFunding(
  rpc: DevnetRpc,
  launch: Launch,
  reserve: string,
  budget: LaunchBudget,
) {
  const p = await proposal(launch, reserve, budget);
  const first = await opening(rpc, p);
  const { blockhash, contextSlot } = await rpc.getLatestBlockhash({
    commitment: "confirmed",
    minContextSlot: first.slot,
  });
  const tx = buildTransaction({ ...p.build, feePayer: reserve, blockhash });
  return simulate(rpc, p, first, tx.serialize(), false, contextSlot);
}

export async function fundDemo(
  rpc: DevnetRpc,
  launch: Launch,
  reserve: string,
  budget: LaunchBudget,
  {
    approvalSha256,
    maxLamports,
    journalPath,
    keyPath,
  }: {
    approvalSha256: string;
    maxLamports: string;
    journalPath: string;
    keyPath: string;
  },
) {
  const p = await proposal(launch, reserve, budget);
  if (
    approvalSha256 !== p.approvalSha256 ||
    maxLamports !== p.intent.maxLamports
  )
    throw Error("Exact demo approval and debit limit required");
  if (existsSync(journalPath))
    throw Error(
      "Existing demo journal. Reconcile the original signature only.",
    );
  const first = await opening(rpc, p);
  const payer = await operatorKey(keyPath, reserve);
  // Exclusive creation claims this attempt before signing. Never reopen for a fresh signature.
  const journal = new BootstrapJournal(journalPath, p.intent, cap, "initial");
  try {
    journal.freeze("opening", first);
    let result: Awaited<ReturnType<typeof simulate>> | undefined;
    class DemoOperator extends Operator {
      override async simulateDebit(
        ...[bytes, , signed, slot]: Parameters<Operator["simulateDebit"]>
      ) {
        result = await simulate(
          rpc,
          p,
          first,
          bytes,
          signed,
          slot ?? result?.simulationSlot,
        );
        // The approval permits a fresh blockhash only before signing. The
        // actual signed simulation and send must use the reserved bytes.
        if (signed) {
          const row = journal.get(step);
          if (!row || !Buffer.from(row.bytes).equals(bytes))
            throw Error("Signed funding bytes differ from the journal");
        }
        return cap;
      }
    }
    const operator = new DemoOperator(
      rpc,
      journal,
      payer,
      async (row, receipt) => {
        if (!result || row.cost !== maxLamports)
          throw Error("Unexpected funding reservation");
        const verified = await verifyEffects(
          rpc,
          p,
          first,
          row.bytes,
          receipt,
          result.simulationSlot,
        );
        if (!verified.failed)
          journal.freeze("verified", {
            signature: row.signature,
            slot: verified.slot,
            lastHeight: row.last_height,
            openingSha256: manifestHash(first),
          });
      },
    );
    const landed = await operator.perform(step, p.build);
    if (!result) throw Error("Missing demo simulation");
    journal.checkSequence([step]);
    return { ...result, status: "finalized" as const, ...landed };
  } finally {
    journal.close();
  }
}

/** Check the prior finalized receipt and signed identity without opening the
 * writer, accessing a private key, replaying a send or inferring current balances. */
export async function verifyDemoFundingJournal(
  launch: Launch,
  reserve: string,
  budget: LaunchBudget,
  {
    approvalSha256,
    journalPath,
  }: { approvalSha256: string; journalPath: string },
) {
  const p = await proposal(launch, reserve, budget);
  if (approvalSha256 !== p.approvalSha256)
    throw Error("Wrong demo funding approval");
  const journal = new BootstrapJournal(journalPath, p.intent, cap, "audit");
  try {
    journal.checkSequence([step]);
    const row = journal.get(step);
    const first = journal.value<Opening>("opening");
    if (
      !row ||
      row.state !== "finalized" ||
      !row.slot ||
      row.cost !== p.intent.maxLamports ||
      !first ||
      !equal(journal.value("verified"), {
        signature: row.signature,
        slot: row.slot,
        lastHeight: row.last_height,
        openingSha256: manifestHash(first),
      })
    )
      throw Error("No verified finalized demo funding");
    checkTemplate(p, row.bytes);
    if ((await verifySignedTransaction(row.bytes)) !== row.signature)
      throw Error("Demo funding signature mismatch");
    return { signature: row.signature, slot: row.slot };
  } finally {
    journal.close();
  }
}
