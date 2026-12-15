/** Exceptional operator path, restricted to a single prepared first extension.
 * It cannot create a new table, change the addresses or advance another step.
 */
import { isDeepStrictEqual } from "node:util";
import { base58 } from "@scure/base";
import { z } from "zod";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
} from "@solana/web3.js";
import {
  PositiveU64Schema as positive,
  U64Schema,
  SignatureSchema,
  HashSchema,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  buildTransaction,
  decodeTransaction,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { nativeBalance } from "../../apps/worker/src/chain";
import { verifyCpmm } from "../program-tests/gate-evidence";
import {
  budgetFor,
  identities,
  reviewedLaunchInput,
  checkOperatorPins,
  type LaunchInput,
} from "./input";
import { expectedPrefix, costsSchema } from "./audit";
import { auditBootstrapHistory } from "./history";
import { BootstrapJournal, operatorKey, type OperatorRow } from "./journal";
import {
  BootstrapOperator,
  guardBootstrapStep,
  bootstrapStepNames,
  requireLaunchEvidence,
} from "./bootstrap-guards";
import { observeExpiry, recoveryWitness } from "./expiry";
import {
  archiveExtension,
  checkTableState,
  extensionName,
  readExtensionArchive,
  verifyExtensionArchive,
} from "./extension-archive";
import { lookupSlot, verifyExecutable } from "./registry";
import { feeFor } from "./funding";

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error("Extension recovery stopped. " + reason);
}
const snapshot = (j: BootstrapJournal) => ({
  rows: j.summary().map((r) => j.get(r.name)!),
  metadata: j.db.query("SELECT key,value FROM meta ORDER BY key").all(),
});

const createReceipt = z.object({
  slot: positive,
  transaction: z.tuple([z.string(), z.literal("base64")]),
  meta: z.object({
    err: z.null(),
    fee: positive,
    preBalances: z.array(U64Schema),
    postBalances: z.array(U64Schema),
  }),
});

async function observe(
  rpc: DevnetRpc,
  rows: OperatorRow[],
  authority: string,
  table: string,
  registry: string,
) {
  const old = rows.at(-1)!,
    created = rows.at(-2)!;
  const hash = decodeTransaction(old.bytes).message.recentBlockhash;
  const expiry = await observeExpiry(rpc, old, hash, created.slot!);
  // Anchor both balances in the exact finalized table creation receipt.
  const receipt = createReceipt.parse(
    await rpc.request("getTransaction", [
      created.signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  const keys = decodeTransaction(created.bytes).message.staticAccountKeys.map(
    (k) => k.toBase58(),
  );
  const i = keys.indexOf(table),
    { preBalances: pre, postBalances: post, fee } = receipt.meta;
  check(
    i > 0 &&
      keys[0] === authority &&
      receipt.slot === created.slot &&
      receipt.transaction[0] ===
        Buffer.from(created.bytes).toString("base64") &&
      pre[i] === "0" &&
      BigInt(post[i]) + BigInt(fee) === BigInt(created.cost) &&
      BigInt(pre[0]) - BigInt(post[0]) === BigInt(created.cost),
    "Creation receipt differs",
  );
  const accountsSlot = await checkTableState(
    rpc,
    {
      authority,
      table,
      registry,
      tableLamports: post[i],
      payerLamports: post[0],
    },
    expiry.slot,
    "finalized",
  );
  for (const [address, expected] of [
    [table, [created]],
    [authority, rows.slice(0, -1).reverse()],
  ] as const) {
    const history = z
      .array(
        z.object({
          signature: SignatureSchema,
          slot: positive,
          err: z.null(),
          confirmationStatus: z.literal("finalized"),
        }),
      )
      .parse(
        await rpc.request("getSignaturesForAddress", [
          address,
          {
            commitment: "finalized",
            minContextSlot: BigInt(accountsSlot),
            limit: expected.length + (address === table ? 1 : 0),
          },
        ]),
      );
    check(
      history.length === expected.length &&
        expected.every(
          (r, i) =>
            r.signature === history[i].signature && r.slot === history[i].slot,
        ),
      "Unexpected table or payer history",
    );
  }
  return {
    ...expiry,
    accountsSlot,
    payerLamports: post[0],
    tableLamports: post[i],
  };
}

export async function recoverFirstExtension(
  op: BootstrapOperator,
  witness: DevnetRpc,
  input: LaunchInput,
  hash: string,
  expired: string,
) {
  const x = reviewedLaunchInput(input, hash);
  const { journal: j, rpc, payer } = op;
  check(
    rpc !== witness && payer.publicKey.toBase58() === x.bootstrapAuthority,
    "Separate witness and original payer required",
  );
  const initial = j.db
    .transaction(() => {
      j.checkSequence(bootstrapStepNames());
      requireLaunchEvidence(j);
      check(!readExtensionArchive(j), "Only one replacement permitted");
      return snapshot(j);
    })
    .deferred();
  const rows = initial.rows,
    old = rows.at(-1),
    created = rows.at(-2);
  check(
    old?.name === extensionName &&
      old.signature === SignatureSchema.parse(expired) &&
      old.state === "prepared" &&
      old.slot === null &&
      created?.name === "lookup-create" &&
      created.state === "finalized" &&
      created.slot &&
      BigInt(old.last_height) >= BigInt(created.last_height),
    "Expected the exact prepared first extension",
  );
  const history = await auditBootstrapHistory(
    rpc,
    j.db.filename,
    x,
    hash,
    j.max,
  );
  check(
    history.status === "unknown" &&
      history.step === extensionName &&
      history.unresolved === expired &&
      history.verified.length === rows.length - 1 &&
      history.verified.every(
        (r, i) =>
          r.signature === rows[i].signature &&
          r.slot === rows[i].slot &&
          r.debitLamports === rows[i].cost,
      ) &&
      BigInt(history.observedDebitLamports) + BigInt(old.cost) <= j.max,
    "Original setup history differs",
  );
  const { registry } = await identities(x);
  const costs = costsSchema.parse(j.value("costs"));
  const config = { registry, planner: x.planner, genesisHash: x.genesisHash };
  const prefix = await expectedPrefix(
    x,
    config,
    costs,
    budgetFor(x, registry, costs),
    lookupSlot(created.bytes),
  );
  const plan = prefix.steps.get(extensionName),
    table = prefix.lookupTable?.toBase58();
  check(table && plan && prefix.keys, "No original table or extension");
  const compose = (blockhash: string) =>
    buildTransaction({
      ...plan,
      feePayer: x.bootstrapAuthority,
      blockhash,
      computeUnitLimit: 1_400_000,
      priorityFeeMicroLamports: 0n,
    });
  const oldHash = decodeTransaction(old.bytes).message.recentBlockhash;
  check(
    (await verifySignedTransaction(
      old.bytes,
      compose(oldHash).message.serialize(),
    )) === expired,
    "Unrecognized prepared message",
  );
  const configured = await observe(
    rpc,
    rows,
    x.bootstrapAuthority,
    table,
    registry.address,
  );
  const publicDevnet = await observe(
    witness,
    rows,
    x.bootstrapAuthority,
    table,
    registry.address,
  );
  check(
    configured.payerLamports === publicDevnet.payerLamports &&
      configured.tableLamports === publicDevnet.tableLamports,
    "Independent observations disagree",
  );
  const min =
    BigInt(configured.accountsSlot) > BigInt(publicDevnet.accountsSlot)
      ? configured.accountsSlot
      : publicDevnet.accountsSlot;
  const fresh = await rpc.getLatestBlockhash({
    commitment: "confirmed",
    minContextSlot: min,
  });
  check(
    fresh.blockhash !== oldHash &&
      BigInt(fresh.contextSlot) >= BigInt(min) &&
      [configured, publicDevnet].every(
        (o) => BigInt(fresh.lastValidBlockHeight) > BigInt(o.height),
      ),
    "No fresh blockhash",
  );
  const tx = compose(fresh.blockhash);
  const fee = await feeFor(rpc, tx.message.serialize());
  const sim = await rpc.simulate(tx.serialize(), {
    minContextSlot: fresh.contextSlot,
    sigVerify: false,
    accounts: [x.bootstrapAuthority, table, registry.address],
  });
  check(
    sim.err === null &&
      sim.accounts?.length === 3 &&
      sim.accounts[1] &&
      sim.accounts[1].address === table &&
      sim.accounts[1].owner ===
        AddressLookupTableProgram.programId.toBase58() &&
      !sim.accounts[1].executable &&
      sim.accounts[1].data.length === 56 + 16 * 32 &&
      sim.accounts[2] === null &&
      BigInt(sim.contextSlot) >= BigInt(fresh.contextSlot) &&
      fee === BigInt(costs.baseFee) &&
      BigInt(configured.payerLamports) -
        BigInt(nativeBalance(sim.accounts[0], x.bootstrapAuthority)) ===
        BigInt(old.cost) &&
      BigInt(sim.accounts[1].lamports) -
        BigInt(configured.tableLamports) +
        fee ===
        BigInt(old.cost),
    "Fresh simulation changed the debit",
  );
  // A newly extended table is usable only in a later bank. Validate the raw
  // post-state here without treating it as an already active lookup.
  const state = AddressLookupTableAccount.deserialize(sim.accounts[1].data);
  check(
    state.deactivationSlot === 18446744073709551615n &&
      state.authority?.toBase58() === x.bootstrapAuthority &&
      isDeepStrictEqual(
        state.addresses.map((a) => a.toBase58()),
        prefix.keys.slice(0, 16),
      ),
    "Different table contents",
  );
  await guardBootstrapStep(rpc, j, x, extensionName);
  const binding = {
    authority: x.bootstrapAuthority,
    table,
    registry: registry.address,
  };
  await checkTableState(
    rpc,
    {
      ...binding,
      payerLamports: configured.payerLamports,
      tableLamports: configured.tableLamports,
    },
    sim.contextSlot,
    "confirmed",
  );
  const replacement = j.db
    .transaction(() => {
      check(
        isDeepStrictEqual(initial, snapshot(j)),
        "Journal changed during proof",
      );
      tx.sign([payer]);
      const next = SignatureSchema.parse(base58.encode(tx.signatures[0]));
      check(next !== expired, "Identical signature");
      archiveExtension(j, {
        ...old,
        table,
        name: extensionName,
        state: "prepared",
        slot: null,
        bytes: Buffer.from(old.bytes).toString("base64"),
        configured,
        publicDevnet,
        replacement: next,
        replacementHeight: fresh.lastValidBlockHeight,
        replacementContextSlot: fresh.contextSlot,
      });
      const changed = j.db
        .query(
          "UPDATE steps SET bytes=?,signature=?,last_height=? WHERE name=? AND signature=? AND state='prepared' AND slot IS NULL",
        )
        .run(
          tx.serialize(),
          next,
          fresh.lastValidBlockHeight,
          extensionName,
          expired,
        );
      check(changed.changes === 1, "Original preparation changed");
      return next;
    })
    .immediate();
  await verifyExtensionArchive(rpc, readExtensionArchive(j), snapshot(j).rows);
  check(
    j.get(extensionName)?.signature === replacement,
    "Replacement no longer current",
  );
  // perform rechecks the exact stored signature and the signed simulation
  // before making the ordinary durable submitted transition.
  const result = await op.perform(
    extensionName,
    plan,
    [],
    async (cost, message) => {
      const row = j.get(extensionName);
      check(
        row?.signature === replacement &&
          cost === BigInt(old.cost) &&
          Buffer.from(message).equals(tx.message.serialize()) &&
          Buffer.from(row.bytes).equals(tx.serialize()) &&
          readExtensionArchive(j)?.replacement === replacement,
        "Prepared extension changed before broadcast",
      );
    },
  );
  check(result.signature === replacement, "Conflicting replacement");
  const audit = await auditBootstrapHistory(rpc, j.db.filename, x, hash, j.max);
  check(
    audit.status === "partial" &&
      audit.nextStep === "lookup-extend-16" &&
      audit.verified.at(-1)?.signature === replacement,
    "Replacement receipt mismatch",
  );
  const confirmedAt = await checkTableState(
    rpc,
    {
      ...binding,
      payerLamports: String(
        BigInt(configured.payerLamports) - BigInt(old.cost),
      ),
      tableLamports: String(
        BigInt(configured.tableLamports) + BigInt(old.cost) - fee,
      ),
    },
    String(BigInt(result.slot) + 1n),
    "finalized",
    prefix.keys.slice(0, 16),
  );
  return {
    expired,
    replacement,
    slot: result.slot,
    cost: old.cost,
    confirmedAt,
  };
}

export function extensionArgs(args: string[]) {
  const argv = args[0] === "--" ? args.slice(1) : args;
  check(
    argv.length === 6 &&
      argv[0] === "--expired" &&
      argv[2] === "--input-sha256" &&
      argv[4] === "--max-lamports",
    "Expected approved signature, digest and limit",
  );
  return {
    expired: SignatureSchema.parse(argv[1]),
    hash: HashSchema.parse(argv[3]),
    max: BigInt(positive.parse(argv[5])),
  };
}
if (import.meta.main) {
  try {
    const e = process.env;
    const { expired, hash, max } = extensionArgs(process.argv.slice(2));
    const x = reviewedLaunchInput(
      await Bun.file(
        e.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
      ).json(),
      hash,
    );
    checkOperatorPins(x, e);
    const rpc = new DevnetRpc(e.SOLANA_RPC_URL ?? ""),
      witness = recoveryWitness(e.SOLANA_RPC_URL ?? "");
    await verifyExecutable(
      rpc,
      x,
      await Bun.file("target/deploy/foliocash.so").bytes(),
    );
    await verifyCpmm(rpc);
    const db = new BootstrapJournal(
      ".local/bootstrap-" + x.programAddress + ".sqlite",
      x,
      max,
      "resume",
    );
    try {
      const op = new BootstrapOperator(
        rpc,
        db,
        await operatorKey(e.BOOTSTRAP_KEYPAIR_PATH ?? "", x.bootstrapAuthority),
        x,
      );
      const r = await recoverFirstExtension(op, witness, x, hash, expired);
      console.log(
        JSON.stringify({
          network: "devnet",
          status: "finalized",
          step: extensionName,
          ...r,
        }),
      );
    } finally {
      db.close();
    }
  } catch (e) {
    const detail =
      e instanceof Error &&
      /^Extension recovery stopped\. [a-zA-Z ,]+$/.test(e.message)
        ? e.message
        : "Check the original journal and finalized history before continuing.";
    console.error("First extension recovery halted.", detail);
    process.exitCode = 1;
  }
}
