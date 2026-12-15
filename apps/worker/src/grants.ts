import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
} from "@solana/spl-token";
import { z } from "zod";
import {
  TOKEN_PROGRAM,
  PositiveU64Schema,
  U64Schema,
  ownerGrant,
  registryRoles,
  type RegistryView,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  deriveAta,
  buildTransaction,
  decodeTransaction,
  verifySignedTransaction,
  validateTokenAccount,
  type SignatureStatus,
} from "@foliocash/sdk";
import { ServiceError, type Principal } from "@foliocash/service-auth";
import {
  feeFor,
  readPortfolio,
  rent,
  nativeBalance,
  spendable,
  type Chain,
} from "./chain";
import { Jobs, type Job } from "./jobs";

export function assertOwner(
  owner: string,
  registry: RegistryView,
  b: LaunchBudget,
) {
  if (
    !PublicKey.isOnCurve(owner) ||
    [
      registry.address,
      registry.programAddress,
      ...registryRoles(registry),
      b.grantTreasury,
      b.relayer,
      b.planner,
      b.bootstrapAuthority,
      b.mintAuthority,
      b.upgradeAuthority,
      b.liquidityAuthority,
    ].includes(owner)
  )
    throw new ServiceError(
      403,
      "WALLET_INELIGIBLE",
      "Choose a separate verified owner wallet.",
    );
}
function pairs(owner: string, r: RegistryView, b: LaunchBudget) {
  return [...r.sources.map((s) => s.mint), r.settlementMint].map((mint, i) => ({
    mint,
    destination: deriveAta(owner, mint),
    source: deriveAta(b.grantTreasury, mint),
    amount: b.sourceAmounts[i] ?? "0",
  }));
}
export function grantTx(
  owner: string,
  r: RegistryView,
  b: LaunchBudget,
  blockhash: string,
) {
  assertOwner(owner, r, b);
  if (b.registryHash !== r.registryHash) throw Error("Launch mismatch");
  const payer = new PublicKey(b.grantTreasury),
    recipient = new PublicKey(owner);
  const instructions = pairs(owner, r, b).flatMap((p) => {
    const mint = new PublicKey(p.mint),
      destination = new PublicKey(p.destination);
    const create = createAssociatedTokenAccountIdempotentInstruction(
      payer,
      destination,
      recipient,
      mint,
    );
    // Settlement account creation is always separate from new cash proceeds.
    return p.amount === "0"
      ? [create]
      : [
          create,
          createTransferCheckedInstruction(
            new PublicKey(p.source),
            mint,
            destination,
            payer,
            BigInt(p.amount),
            6,
          ),
        ];
  });
  instructions.push(
    SystemProgram.transfer({
      fromPubkey: payer,
      toPubkey: recipient,
      lamports: BigInt(b.grantLamports),
    }),
  );
  return buildTransaction({
    feePayer: b.grantTreasury,
    instructions,
    blockhash,
    computeUnitLimit: 400000,
    priorityFeeMicroLamports: 0n,
  });
}
export async function grantFunding(
  rpc: Chain,
  r: RegistryView,
  b: LaunchBudget,
  retained?: bigint,
  reader: Pick<Chain, "getMultipleAccounts"> = rpc,
  minContextSlot?: string,
) {
  const [p, minimum] = await Promise.all([
    readPortfolio(reader, r, b.grantTreasury, minContextSlot),
    retained ?? rent(rpc, 0),
  ]);
  return {
    native: spendable(p.nativeLamports, minimum),
    sources: p.balances,
    contextSlot: p.contextSlot,
  };
}
export async function reserveGrant(
  jobs: Jobs,
  rpc: Chain,
  r: RegistryView,
  principal: Principal,
) {
  assertOwner(principal.owner, r, jobs.budget);
  const existing = jobs.grantFor(principal);
  if (existing) return jobs.get(existing.idempotencyKey);
  await rpc.assertDevnet();
  const funds = await grantFunding(rpc, r, jobs.budget);
  return jobs.reserveGrant(principal, funds);
}
export async function prepareGrant(
  jobs: Jobs,
  rpc: Chain,
  r: RegistryView,
  treasury: Keypair,
  id: string,
) {
  const job = jobs.get(id),
    b = jobs.budget;
  if (job.kind !== "grant" || treasury.publicKey.toBase58() !== b.grantTreasury)
    throw Error("Grant identity mismatch");
  if (job.progress.stage !== "created") return job;
  await rpc.assertDevnet();
  const validity = await rpc.getLatestBlockhash();
  const tx = grantTx(job.owner, r, b, validity.blockhash);
  const message = tx.message.serialize();
  const keys = pairs(job.owner, r, b);
  const addresses = [
    b.grantTreasury,
    job.owner,
    ...keys.map((p) => p.destination),
  ];
  const [fee, ataRent, mandateRent, walletRent, before] = await Promise.all([
    feeFor(rpc, message),
    rent(rpc, 165),
    rent(rpc, 388),
    rent(rpc, 0),
    rpc.getMultipleAccounts(addresses, {
      commitment: "confirmed",
      minContextSlot: validity.contextSlot,
    }),
  ]);
  if (
    fee + 4n * ataRent > BigInt(b.grantFeeAndRentLamports) ||
    BigInt(ownerGrant(String(mandateRent + 7n * ataRent + 5n * fee))) >
      BigInt(b.grantLamports)
  )
    throw new ServiceError(
      409,
      "GRANT_PAUSED",
      "Owner account costs exceed the reserved starter budget.",
    );
  const simulation = await rpc.simulate(tx.serialize(), {
    minContextSlot: before.contextSlot,
    accounts: addresses,
  });
  if (
    simulation.err !== null ||
    !simulation.accounts ||
    simulation.accounts.length !== 6 ||
    before.accounts.length !== 6
  )
    throw Error("Grant simulation failed");
  const after = simulation.accounts;
  const debit =
    BigInt(nativeBalance(before.accounts[0], b.grantTreasury)) -
    BigInt(nativeBalance(after[0], b.grantTreasury));
  const credit =
    BigInt(nativeBalance(after[1], job.owner)) -
    BigInt(nativeBalance(before.accounts[1], job.owner));
  if (
    debit > BigInt(job.reserved) ||
    BigInt(nativeBalance(after[0], b.grantTreasury)) < walletRent ||
    debit < fee + credit ||
    credit !== BigInt(b.grantLamports)
  )
    throw Error("Unexpected native grant");
  let deposits = 0n;
  for (const [i, p] of keys.entries()) {
    const check = {
      mint: p.mint,
      authority: job.owner,
      address: p.destination,
    };
    const prior = before.accounts[2 + i],
      next = after[2 + i];
    const create = !prior || prior.owner === SystemProgram.programId.toBase58();
    const start = create
      ? 0n
      : BigInt(validateTokenAccount(prior, check).amount);
    const held = BigInt(
      create
        ? nativeBalance(prior, p.destination)
        : U64Schema.parse(prior.lamports),
    );
    const topUp = create && held < ataRent ? ataRent - held : 0n;
    if (
      !next ||
      BigInt(next.lamports) !== held + topUp ||
      BigInt(validateTokenAccount(next, check).amount) - start !==
        BigInt(p.amount)
    )
      throw Error("Unexpected grant simulation effects");
    deposits += topUp;
  }
  if (debit !== fee + credit + deposits)
    throw Error("Unexplained simulated grant debit");
  const signed = jobs.signGrant(id, job.owner, () => {
    tx.sign([treasury]);
    return tx.serialize();
  });
  return jobs.prepare(id, signed, validity, message);
}

const tokenRow = z.object({
  accountIndex: U64Schema,
  owner: z.string(),
  mint: z.string(),
  programId: z.literal(TOKEN_PROGRAM),
  uiTokenAmount: z.object({ amount: U64Schema, decimals: z.literal("6") }),
});
const metaSchema = z.object({
  err: z.null(),
  status: z.strictObject({ Ok: z.null() }).optional(),
  loadedAddresses: z
    .strictObject({
      writable: z.tuple([]),
      readonly: z.tuple([]),
    })
    .optional(),
  preBalances: z.array(U64Schema),
  postBalances: z.array(U64Schema),
  fee: PositiveU64Schema,
  preTokenBalances: z.array(tokenRow),
  postTokenBalances: z.array(tokenRow),
});
export async function verifyGrant(
  rpc: Pick<Chain, "request">,
  r: RegistryView,
  b: LaunchBudget,
  j: Job,
  status: SignatureStatus,
) {
  if (
    j.kind !== "grant" ||
    !j.bytes ||
    !("signature" in j.progress) ||
    !j.progress.signature ||
    status.err !== null ||
    !["confirmed", "finalized"].includes(status.confirmationStatus)
  )
    throw Error("Missing committed grant");
  const signature = j.progress.signature;
  const tx = decodeTransaction(j.bytes),
    expected = grantTx(j.owner, r, b, tx.message.recentBlockhash);
  if (
    (await verifySignedTransaction(j.bytes, expected.message.serialize())) !==
    signature
  )
    throw Error("Grant identity changed");
  const data = await rpc.request("getTransaction", [
    signature,
    {
      commitment: status.confirmationStatus,
      maxSupportedTransactionVersion: 0,
      encoding: "base64",
    },
  ]);
  const result = z
    .object({
      meta: metaSchema,
      slot: z.literal(status.slot),
      transaction: z.tuple([
        z.literal(Buffer.from(j.bytes).toString("base64")),
        z.literal("base64"),
      ]),
    })
    .parse(data);
  const m = result.meta;
  const accountCount = tx.message.staticAccountKeys.length;
  if (
    m.preBalances.length !== accountCount ||
    m.postBalances.length !== accountCount ||
    BigInt(m.fee) > BigInt(b.grantFeeAndRentLamports)
  )
    throw Error("Invalid grant balances or fee");
  const index = (address: string) => {
    const i = tx.message.staticAccountKeys.findIndex(
      (key) => key.toBase58() === address,
    );
    if (i < 0) throw Error("Missing grant account");
    return i;
  };
  const grant = BigInt(b.grantLamports),
    fee = BigInt(m.fee);
  const changes = new Map<number, bigint>([[index(j.owner), grant]]);
  let debit = grant + fee;
  let deposit: bigint | undefined;
  let preCount = 0,
    postCount = 0;
  const createdBalances: bigint[] = [];
  const change = (
    address: string,
    owner: string,
    mint: string,
    mayCreate: boolean,
  ) => {
    const i = index(address);
    const before = BigInt(m.preBalances[i]),
      after = BigInt(m.postBalances[i]);
    const present = m.preTokenBalances.some(
      (row) => row.accountIndex === String(i),
    );
    postCount++;
    if (present) preCount++;
    if (after === 0n) throw Error("Missing funded grant account");
    if (!present && mayCreate) {
      // A system account can be prefunded. Only its shortfall to the shared
      // ATA deposit may be paid. A fully prefunded address needs no top-up.
      const topUp = after - before;
      if (
        topUp < 0n ||
        (topUp > 0n &&
          ((deposit !== undefined && after !== deposit) ||
            4n * after + fee > BigInt(b.grantFeeAndRentLamports)))
      )
        throw Error("Unexpected grant account deposit");
      if (topUp > 0n) deposit = after;
      createdBalances.push(after);
      changes.set(i, topUp);
      debit += topUp;
    }
    const amount = (rows: typeof m.preTokenBalances, optional: boolean) => {
      const matches = rows.filter((x) => x.accountIndex === String(i));
      if (!matches.length && optional) return 0n;
      if (
        matches.length !== 1 ||
        matches[0].owner !== owner ||
        matches[0].mint !== mint
      )
        throw Error("Token balance identity mismatch");
      return BigInt(matches[0].uiTokenAmount.amount);
    };
    return (
      amount(m.postTokenBalances, false) - amount(m.preTokenBalances, mayCreate)
    );
  };
  for (const p of pairs(j.owner, r, b)) {
    if (
      change(p.destination, j.owner, p.mint, true) !== BigInt(p.amount) ||
      (p.amount !== "0" &&
        change(p.source, b.grantTreasury, p.mint, false) !== -BigInt(p.amount))
    )
      throw Error("Token grant delta mismatch");
  }
  if (
    m.preTokenBalances.length !== preCount ||
    m.postTokenBalances.length !== postCount
  )
    throw Error("Unexpected grant token account");
  changes.set(index(b.grantTreasury), -debit);
  if (
    createdBalances.some((paid) => paid < (deposit ?? 0n)) ||
    debit > BigInt(j.reserved) ||
    debit > grant + BigInt(b.grantFeeAndRentLamports) ||
    m.postBalances.some(
      (value, i) =>
        BigInt(value) - BigInt(m.preBalances[i]) !== (changes.get(i) ?? 0n),
    )
  )
    throw Error("Unexpected native effect");
  return true;
}
