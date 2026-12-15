/** Test-only operator rehearsal with an ephemeral ledger. The sole optional
 * argument saves public observations from the completed fixture run. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import {
  decodeTransaction,
  registryPda,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { withBootstrapValidator, type Lab } from "./bootstrap-lab/validator";
import { BootstrapJournal } from "./bootstrap/journal";
import { programDataAddress } from "./bootstrap/loader";
import { auditUpload } from "./bootstrap/upload-history";
import { performUpload, quoteUpload } from "./deploy-program";
import { runFunding } from "./fund-devnet";
import { verifyProgram } from "../apps/worker/src/launch";

const disposable = () => Keypair.generate().publicKey.toBase58();

async function checkFunding(h: Lab) {
  const file = join(h.tmp, "funding.json");
  const key = join(h.tmp, "test-owner.json");
  const input = {
    ...h.x,
    testReserveOwner: h.creator.publicKey.toBase58(),
    programAddress: disposable(),
    bootstrapAuthority: disposable(),
    upgradeAuthority: disposable(),
    liquidityAuthority: disposable(),
    relayerBudgetLamports: "5000000",
    maxAttemptFeeLamports: "10000",
  };
  await writeFile(file, JSON.stringify(input), { mode: 0o600, flag: "wx" });
  await writeFile(key, JSON.stringify([...h.creator.secretKey]), {
    mode: 0o600,
    flag: "wx",
  });
  const pins = {
    FOLIOCASH_BOOTSTRAP_INPUT_PATH: file,
    FOLIOCASH_TEST_RESERVE_OWNER: input.testReserveOwner,
    FOLIOCASH_PROGRAM_ID: input.programAddress,
    FOLIOCASH_BOOTSTRAP_AUTHORITY: input.bootstrapAuthority,
    FOLIOCASH_UPGRADE_AUTHORITY: input.upgradeAuthority,
    FOLIOCASH_LIQUIDITY_AUTHORITY: input.liquidityAuthority,
    FOLIOCASH_BUFFER_ADDRESS: disposable(),
  };
  const preview = await runFunding(["--dry-run"], pins, h.tmp, () => h.rpc);
  assert(
    preview.mode === "dry-run" && preview.funded && !preview.journalPresent,
  );
  const transfer = (mode: "--apply" | "--resume") =>
    runFunding(
      [
        mode,
        "--approval-sha256",
        preview.approvalSha256,
        "--max-lamports",
        "1570005000",
      ],
      { ...pins, OWNER_KEYPAIR_PATH: key },
      h.tmp,
      () => h.rpc,
    );
  const original = h.rpc.send;
  const sends: string[] = [];
  h.rpc.send = async (raw) => {
    sends.push(await verifySignedTransaction(raw));
    assert.equal(sends.length, 1);
    return original.call(h.rpc, raw);
  };
  let initial;
  try {
    initial = await transfer("--apply");
    assert(initial.mode === "initial" && initial.status === "finalized");
    assert.equal(initial.debitLamports, "1570005000");
    const replay = await transfer("--resume");
    assert(replay.mode === "resume" && replay.status === "finalized");
    assert.equal(replay.signature, initial.signature);
    assert.equal(replay.slot, initial.slot);
    assert.deepEqual(sends, [initial.signature]);
  } finally {
    h.rpc.send = original;
  }
  const { accounts } = await h.rpc.getMultipleAccounts(
    [
      input.testReserveOwner,
      input.upgradeAuthority,
      input.bootstrapAuthority,
      input.liquidityAuthority,
      input.grantTreasury,
      input.relayer,
    ],
    { commitment: "finalized", minContextSlot: initial.slot },
  );
  assert.deepEqual(
    accounts.map((a) => a?.lamports ?? "0"),
    ["429995000", "350000000", "720000000", "500000000", "0", "0"],
  );
  console.log(
    "LOCAL finalized one three-recipient funding transaction, original signature reconciled, no second transfer.",
  );
  return {
    status: initial.status,
    slot: initial.slot,
    signature: initial.signature,
    submissions: sends.length,
    resumed: true,
    feeLamports: initial.feeLamports,
    debitLamports: initial.debitLamports,
    payerAfterLamports: initial.payerAfterLamports,
    credits: initial.intent.transfers,
    grantAfterLamports: accounts[4]?.lamports ?? "0",
    relayerAfterLamports: accounts[5]?.lamports ?? "0",
  };
}

async function checkUpload(h: Lab) {
  // The validator has its own rent schedule. Use a separate, disposable
  // payer for this test. The funding split above models devnet prices.
  const buffer = Keypair.generate(),
    program = Keypair.generate(),
    payer = h.payer;
  const roles = {
    program: program.publicKey.toBase58(),
    buffer: buffer.publicKey.toBase58(),
    authority: payer.publicKey.toBase58(),
  };
  const bytes = await Bun.file(h.program).bytes();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal(sha256, h.x.programSha256);
  const { rpc } = h;
  const quote = await quoteUpload(rpc, roles, bytes);
  assert.equal(quote.summary.largestTransactionBytes, 1232);
  assert.equal(quote.summary.transactions, 72);
  assert.equal(quote.summary.quotedFeesLamports, "370000");
  const max = BigInt(quote.summary.grossLimitRequired);
  const registryAddress = registryPda(roles.program).address;
  const identity = { localGenesis: h.genesis, sha256, roles, registryAddress };
  const path = join(h.tmp, "test-upload.sqlite");
  const opening = await rpc.getAccount(roles.authority, {
    commitment: "finalized",
  });
  assert(
    opening &&
      BigInt(opening.lamports) >= BigInt(quote.summary.requiredWorkingLamports),
  );
  const upload = async (
    mode: "initial" | "resume",
    expiredSignature?: string,
  ) => {
    const current =
      mode === "initial" ? quote : await quoteUpload(rpc, roles, bytes);
    const journal = new BootstrapJournal(path, identity, max, mode);
    try {
      return await performUpload({
        rpc,
        roles,
        bytes,
        registryAddress,
        journal,
        quote: current,
        payer,
        buffer,
        program,
        mode,
        recovery: expiredSignature
          ? {
              expectedSignature: expiredSignature,
              witness: await h.anotherReader(),
            }
          : undefined,
      });
    } finally {
      journal.close();
    }
  };
  const audit = () => auditUpload(rpc, path, identity, max, roles, bytes);
  const sent: string[] = [];
  const sizes: { bytes: number; signatures: number }[] = [];
  const send = rpc.send,
    status = rpc.getSignatureStatus;
  rpc.send = async (raw) => {
    const signature = await verifySignedTransaction(raw);
    // Operator reconciles transport errors. Record even a rejected duplicate
    // so the final history comparison detects every attempted submission.
    sent.push(signature);
    assert.equal(new Set(sent).size, sent.length);
    sizes.push({
      bytes: raw.length,
      signatures: decodeTransaction(raw).signatures.length,
    });
    return send.call(rpc, raw);
  };
  const interruption = Error(
    "Interrupt after first signed write was submitted",
  );
  rpc.getSignatureStatus = async (sig) => {
    if (sent.length === 2) throw interruption;
    return status.call(rpc, sig);
  };
  try {
    try {
      await assert.rejects(upload("initial"), (e) => e === interruption);
    } finally {
      rpc.getSignatureStatus = status;
    }
    assert.equal(sent.length, 2);
    for (let i = 0; i < 150; i++) {
      const state = await rpc.getSignatureStatus(sent[1]);
      if (state?.confirmationStatus === "finalized") {
        assert.equal(state.err, null);
        break;
      }
      await Bun.sleep(250);
    }
    const partial = await audit();
    assert(partial.status === "partial" && partial.verified.length === 2);
    assert.deepEqual(
      partial.verified.map((r) => r.signature),
      sent,
    );
    console.log(
      "LOCAL recovered the first two finalized upload signatures with a read-only audit.",
    );
    // Discard the third packet before it reaches the validator. Simulate
    // process loss immediately after this failed handoff. A second reader
    // here is a separate client to the same isolated ledger.
    const broadcast = rpc.send;
    let discarded: string | undefined;
    rpc.send = async (raw) => {
      discarded = await verifySignedTransaction(raw);
      throw interruption;
    };
    rpc.getSignatureStatus = async (sig) => {
      if (discarded && sig === discarded) throw interruption;
      return status.call(rpc, sig);
    };
    try {
      await assert.rejects(upload("resume"), (e) => e === interruption);
    } finally {
      rpc.getSignatureStatus = status;
      rpc.send = broadcast;
    }
    const lost = await audit();
    assert(
      discarded &&
        lost.status === "unknown" &&
        lost.step === "write-960" &&
        lost.unresolved === discarded &&
        lost.verified.length === 2,
    );
    const deadline = Date.now() + 150000;
    while (
      BigInt(
        String(
          await rpc.request("getBlockHeight", [{ commitment: "finalized" }]),
        ),
      ) <= BigInt(lost.lastValidBlockHeight)
    ) {
      assert(Date.now() < deadline, "Did not reach finalized expiry");
      await Bun.sleep(500);
    }
    await assert.rejects(upload("resume"), /Expired, unresolved/);
    assert.equal(sent.length, 2);
    const last = await upload("resume", discarded);
    const final = await audit();
    assert(last && final.status === "finalized");
    assert.equal(final.activation.signature, last.signature);
    assert.equal(final.activation.slot, last.slot);
    assert.equal(final.verified.length, quote.summary.transactions);
    assert(!sent.includes(discarded));
    assert.deepEqual(final.expiredWrites, [
      { name: "write-960", signature: discarded, replacement: sent[2] },
    ]);
    console.log(
      "LOCAL verified one expired write and its archived replacement. The original never reached the validator.",
    );
    assert.deepEqual(
      final.verified.map((r) => r.signature),
      sent,
    );
    const expected =
      BigInt(quote.summary.accountRent) +
      BigInt(quote.summary.quotedFeesLamports);
    assert.equal(BigInt(final.observedDebitLamports), expected);
    const programData = programDataAddress(roles.program).toBase58();
    const {
      accounts: [closing, drained, registry, deployed],
    } = await rpc.getMultipleAccounts(
      [roles.authority, roles.buffer, registryAddress, programData],
      { commitment: "finalized", minContextSlot: last.slot },
    );
    assert(
      closing &&
        BigInt(opening.lamports) - BigInt(closing.lamports) === expected,
    );
    assert.equal(drained, null);
    assert.equal(registry, null);
    assert.equal(deployed?.data.length, 45 + bytes.length);
    await verifyProgram(rpc, {
      address: roles.program,
      programData,
      slot: last.slot,
      bytes: bytes.length,
      upgradeAuthority: roles.authority,
      sha256,
    });
    console.log(
      "LOCAL finalized and audited",
      final.verified.length,
      "upload transactions. Verified",
      bytes.length,
      "executable bytes, activation slot, authority, drained buffer and payer debit",
      final.observedDebitLamports,
    );
    return {
      status: final.status,
      roles,
      programData,
      activationSlot: last.slot,
      executableBytes: bytes.length,
      programDataBytes: deployed.data.length,
      bufferClosed: drained === null,
      interruptedAfter: partial.verified.map((r) => r.signature),
      submissions: sent.length,
      accountRent: quote.summary.accountRent,
      bufferRent: quote.summary.temporaryBufferRent,
      networkFees: quote.summary.quotedFeesLamports,
      observedDebitLamports: final.observedDebitLamports,
      rows: final.verified.map((r, i) => ({ ...r, ...sizes[i] })),
    };
  } finally {
    rpc.send = send;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  assert(args.length === 0 || (args.length === 1 && args[0] === "--record"));
  const validator = Bun.which("solana-test-validator");
  assert(validator);
  const validatorSha256 = createHash("sha256")
    .update(await Bun.file(validator).bytes())
    .digest("hex");
  const evidence = await withBootstrapValidator(async (h) => {
    assert(h.genesis && h.genesis !== DEVNET_GENESIS_HASH);
    assert.equal(await h.rpc.request("getGenesisHash"), h.genesis);
    const funding = await checkFunding(h);
    const upload = await checkUpload(h);
    return {
      scope:
        "Local validator · synthetic ledger, fixture program and separate disposable upload payer",
      checkedAt: new Date().toISOString(),
      genesis: h.genesis,
      programHash: h.x.programSha256,
      validatorSha256,
      funding,
      upload,
    };
  });
  if (args[0] === "--record")
    await writeFile(
      "artifacts/deployment-local.json",
      JSON.stringify(evidence, null, 2) + "\n",
    );
}
