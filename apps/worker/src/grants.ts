import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
} from "@solana/spl-token";
import { z } from "zod";
import {
  TOKEN_PROGRAM,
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
) {
  const [p, minimum] = await Promise.all([
    readPortfolio(rpc, r, b.grantTreasury),
    retained ?? rent(rpc, 0),
  ]);
  return { native: spendable(p.nativeLamports, minimum), sources: p.balances };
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
  for (const [i, p] of keys.entries()) {
    const check = {
      mint: p.mint,
      authority: job.owner,
      address: p.destination,
    };
    const prior = before.accounts[2 + i],
      next = after[2 + i];
    const start =
      !prior ||
      (prior.owner === SystemProgram.programId.toBase58() &&
        !prior.data.length &&
        !prior.executable)
        ? 0n
        : BigInt(validateTokenAccount(prior, check).amount);
    if (
      !next ||
      BigInt(validateTokenAccount(next, check).amount) - start !==
        BigInt(p.amount)
    )
      throw Error("Unexpected grant simulation effects");
  }
  tx.sign([treasury]);
  return jobs.prepare(id, tx.serialize(), validity, message);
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
  preBalances: z.array(U64Schema),
  postBalances: z.array(U64Schema),
  fee: U64Schema,
  preTokenBalances: z.array(tokenRow),
  postTokenBalances: z.array(tokenRow),
});
export async function verifyGrant(
  rpc: Chain,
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
    status.confirmationStatus === "processed"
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
  const index = (address: string) => {
    const i = tx.message.staticAccountKeys.findIndex(
      (key) => key.toBase58() === address,
    );
    if (i < 0) throw Error("Missing grant account");
    return i;
  };
  const delta = (address: string) => {
    const i = index(address);
    return BigInt(m.postBalances[i]) - BigInt(m.preBalances[i]);
  };
  if (
    delta(j.owner) !== BigInt(b.grantLamports) ||
    -delta(b.grantTreasury) > BigInt(j.reserved) ||
    -delta(b.grantTreasury) < BigInt(b.grantLamports) + BigInt(m.fee)
  )
    throw Error("Unexpected native effect");
  const change = (
    address: string,
    owner: string,
    mint: string,
    mayCreate: boolean,
  ) => {
    const amount = (rows: typeof m.preTokenBalances, optional: boolean) => {
      const matches = rows.filter(
        (x) => x.accountIndex === String(index(address)),
      );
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
  return true;
}
