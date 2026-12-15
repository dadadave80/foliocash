/**
 * T12 integration only. The child validator, keys, market and reference
 * responses are isolated fixtures. Only the child loopback URL may be fetched.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTransferCheckedInstruction } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  CPMM_PROGRAM,
  CreateMandateParamsSchema,
  DEVNET_GENESIS_HASH,
  ExecutionReceiptSchema,
  SOURCE_INDICES,
  U64Schema,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  deriveAta,
  deriveMandateAddress,
  minimumReceipt,
  verifySignedTransaction,
} from "@foliocash/sdk";
import {
  createBenchmarks,
  parsePrices,
  TOKEN_PRICE_ENDPOINT,
} from "@foliocash/planner";
import { allowance, rawResponse } from "../packages/planner/tests/references";
import { options, type Context } from "../apps/cli/src/common";
import { run } from "../apps/cli/src/index";
import { Journal } from "../apps/cli/src/journal";
import type { Result } from "../apps/cli/src/transaction";
import {
  withLocalValidator,
  type LocalValidator,
} from "./program-tests/loopback";

const proof = z.object({
  slot: U64Schema,
  transaction: z.tuple([z.string(), z.literal("base64")]),
  meta: z.object({
    err: z.unknown(),
    fee: U64Schema,
    computeUnitsConsumed: U64Schema,
    preBalances: z.array(U64Schema),
    postBalances: z.array(U64Schema),
    preTokenBalances: z.array(z.unknown()),
    postTokenBalances: z.array(z.unknown()),
    logMessages: z.array(z.string()),
  }),
});
const write = ["--apply", "--budget-lamports", "50000000"];
const one = async (value: ReturnType<typeof run>) => {
  const row = await value;
  assert(row && "stage" in row && "signature" in row && row.signature);
  return { ...row, signature: row.signature };
};

/** Independent of the CLI report. Compare the persisted bytes, fee, payer,
 * signatures, swap count and success/error against finalized ledger data. */
async function inspect(h: LocalValidator, journal: Journal, signature: string) {
  const e = journal.get(signature),
    action = e.action.kind;
  const stale = action === "stale-probe",
    economic = action === "execute" || stale;
  assert.equal(e.stage, stale ? "failed" : "finalized");
  const tx = proof.parse(
    await h.rpc.request("getTransaction", [
      signature,
      {
        encoding: "base64",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  assert.equal(tx.slot, e.slot);
  assert.equal(tx.transaction[0], Buffer.from(e.bytes).toString("base64"));
  assert.equal(await verifySignedTransaction(e.bytes), signature);
  const { message, signatures } = decodeTransaction(e.bytes);
  const signers = message.staticAccountKeys
    .slice(0, signatures.length)
    .map((k) => k.toBase58());
  assert.deepEqual(
    signers,
    economic ? [h.relayer.publicKey.toBase58(), h.plannerId] : [h.ownerId],
  );
  assert.equal(signers[0], e.feePayer);
  assert.equal(message.recentBlockhash, e.validity.blockhash);
  const { meta } = tx;
  const debit = BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]);
  assert(
    BigInt(meta.fee) > 0n && BigInt(meta.fee) <= BigInt(e.reservedLamports),
  );
  assert(debit <= BigInt(e.reservedLamports));
  if (economic || action === "cancel") assert.equal(debit, BigInt(meta.fee));
  const swaps = meta.logMessages.filter(
    (l) => l === "Program " + CPMM_PROGRAM + " success",
  ).length;
  if (stale) {
    assert.deepEqual(meta.err, { InstructionError: ["2", { Custom: "6110" }] });
    assert.deepEqual(meta.preTokenBalances, meta.postTokenBalances);
    assert.deepEqual(e.evidence, {
      expectedRejection: "StaleSequence",
      transactionError: meta.err,
      customCode: 6110,
      feesLamports: meta.fee,
    });
  } else assert.equal(meta.err, null);
  if (action !== "execute") {
    assert.equal(swaps, 0);
    assert(
      !meta.logMessages.some((l) =>
        l.startsWith("Program " + CPMM_PROGRAM + " invoke"),
      ),
    );
  } else {
    const { receipt } = z
      .object({ receipt: ExecutionReceiptSchema })
      .parse(e.evidence);
    assert.equal(receipt.legs.length, swaps);
    assert.equal(receipt.signature, signature);
    assert.equal(receipt.slot, e.slot);
    assert.equal(message.version, swaps === 3 ? 0 : "legacy");
  }
  return {
    action,
    mandate:
      e.action.kind === "create"
        ? deriveMandateAddress(
            h.registry.programAddress,
            e.action.intent.owner,
            e.action.intent.nonceHex,
          )
        : e.action.mandate.address,
    signature,
    slot: tx.slot,
    stage: e.stage,
    finalized: true,
    payer: economic ? "relayer" : "owner",
    signatures: signatures.length,
    bytes: e.bytes.length,
    lookupTables: message.addressTableLookups.length,
    feeLamports: meta.fee,
    payerDebitLamports: debit.toString(),
    reservedLamports: e.reservedLamports,
    computeUnits: meta.computeUnitsConsumed,
    successfulSwapCpis: swaps,
    evidence: e.evidence,
  };
}

export async function exercise(
  h: LocalValidator,
  patientOnly = false,
  interrupt = false,
) {
  assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert(
    h.genesis &&
      h.genesis !== DEVNET_GENESIS_HASH &&
      (await h.rpc.request("getGenesisHash")) === h.genesis,
  );
  const { ownerId, plannerId, recipient, registry, rpc } = h;
  const payer = h.relayer.publicKey.toBase58(),
    program = registry.programAddress;
  const appPlanner = Keypair.generate().publicKey.toBase58();
  assert.equal(
    new Set([ownerId, plannerId, recipient, payer, appPlanner]).size,
    5,
  );
  const keys = { owner: h.owner, planner: h.planner, payer: h.relayer };
  const file = async (name: string, data: unknown) => {
    const path = join(h.tmp, name + ".json");
    await writeFile(path, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    return path;
  };
  const t0 = Date.now() - 60000;
  const marketEnv = {
    FOLIOCASH_REGISTRY_PATH: await file("config", {
      registry,
      planner: appPlanner,
      genesisHash: DEVNET_GENESIS_HASH,
    }),
    FOLIOCASH_BENCHMARKS_PATH: await file(
      "benchmarks",
      createBenchmarks(
        registry.sources.map((s) => s.mint),
        parsePrices(rawResponse(undefined, t0), t0),
        t0,
      ),
    ),
    COINGECKO_PRO_API_KEY: "isolated-test-fixture",
    CLI_PLANNER_KEYPAIR_PATH: await file(
      "planner",
      Array.from(keys.planner.secretKey),
    ),
    CLI_RELAYER_KEYPAIR_PATH: await file(
      "payer",
      Array.from(keys.payer.secretKey),
    ),
  };
  process.env.OWNER_KEYPAIR_PATH = await file(
    "owner",
    Array.from(keys.owner.secretKey),
  );
  const forbidden = [
    CPMM_PROGRAM,
    registry.cpmmAuthority,
    ...registry.sources.flatMap((s) => [
      s.pool,
      s.ammConfig,
      s.observation,
      s.sourceVault,
      s.settlementVault,
    ]),
  ];
  const database = join(h.tmp, "independent.sqlite");
  const path = ["--program", program];
  const relayer = ["--fee-payer", payer];
  const sent = new Set<string>();
  let blockedReads = 0;
  let ownerOnly = false,
    prices = 0,
    journal: Journal | undefined;
  const offline = () => {
    ownerOnly = true;
    for (const key of Object.keys(marketEnv)) delete process.env[key];
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (
      url.startsWith(TOKEN_PRICE_ENDPOINT + "?") ||
      url === "https://pro-api.coingecko.com/api/v3/key"
    ) {
      assert(!ownerOnly);
      assert.equal(
        new Headers(init?.headers).get("x-cg-pro-api-key"),
        marketEnv.COINGECKO_PRO_API_KEY,
      );
      if (url.endsWith("/key")) return allowance();
      prices++;
      return new Response(rawResponse(undefined, Date.now()));
    }
    assert.equal(url, h.url);
    assert.equal(init?.redirect, "error");
    const body = String(init?.body);
    if (ownerOnly && forbidden.some((address) => body.includes(address))) {
      if (interrupt && body.includes('"getMultipleAccounts"')) {
        blockedReads++;
        return new Response("Isolated market unavailable", { status: 503 });
      }
      assert.fail("Owner exit attempted to use the DEX");
    }
    // The transport must never see the CLI send before durable reservation.
    if (journal && body.includes('"sendTransaction"')) {
      const encoded = JSON.parse(body).params[0];
      const bytes = Buffer.from(encoded, "base64");
      const signature = await verifySignedTransaction(bytes);
      const e = journal.get(signature);
      assert.equal(e.stage, "submitted");
      assert(e.firstBroadcastAt && BigInt(e.reservedLamports) > 0n);
      assert.equal(Buffer.from(e.bytes).toString("base64"), encoded);
      assert(!sent.has(signature));
      sent.add(signature);
      if (ownerOnly) {
        const { message } = decodeTransaction(bytes);
        assert.equal(message.version, "legacy");
        assert(
          !message.staticAccountKeys.some((k) =>
            forbidden.includes(k.toBase58()),
          ),
        );
      }
    }
    return original(h.url, init);
  }) as typeof fetch;

  // Reopen the private journal on each invocation, like a fresh CLI process.
  const cli = async (
    argv: string[],
    hooks: Partial<Pick<Context, "pollLimit" | "report">> = {},
  ) => {
    assert(!journal);
    const args = options([...argv, "--network", "devnet"]);
    journal = new Journal(database);
    try {
      return await run({
        args,
        rpc,
        journal,
        remaining: BigInt(args["budget-lamports"] ?? "0"),
        ...hooks,
      });
    } finally {
      journal.close();
      journal = undefined;
    }
  };
  const status = async (mandate: string) => {
    const summary = await cli(["status", "--mandate", mandate, ...path]);
    assert(summary && "sources" in summary);
    assert.deepEqual(summary.mandate, await h.state(mandate));
    return summary;
  };
  const prepareIntent = async (name: string, caps: string[]) => {
    ownerOnly = false;
    Object.assign(process.env, marketEnv);
    const terms =
      name === "small-patient"
        ? "examples/cli/patient-small.example.json"
        : await file(name, {
            mode: name === "complete" ? "complete_only" : "patient",
            target: name === "complete" ? "700000000" : "750000000",
            surplus: "7500000",
            durationSeconds: "3600",
            caps,
            floors: caps.map((c) =>
              c === "0" ? { num: "0", den: "1" } : { num: "9", den: "10" },
            ),
          });
    const intent = CreateMandateParamsSchema.parse(
      await cli([
        "prepare",
        "--owner",
        ownerId,
        "--planner",
        plannerId,
        "--recipient",
        recipient,
        "--terms",
        terms,
      ]),
    );
    assert.equal(intent.planner, plannerId);
    assert.equal(intent.recipient, recipient);
    const mandate = deriveMandateAddress(program, ownerId, intent.nonceHex);
    const args = ["--intent", await file(name + "-intent", intent)];
    const simulation = await cli(["create", ...args]);
    assert(
      simulation && "stage" in simulation && simulation.stage === "simulated",
    );
    assert.equal(simulation.mandate, mandate);
    assert.equal(await rpc.getAccount(mandate), null);
    return { args, mandate, intent };
  };
  const native = async (key: string) => BigInt((await h.account(key)).lamports);
  const initial = {
    owner: await native(ownerId),
    relayer: await native(payer),
  };
  const waitForFinalized = async (signature: string) => {
    for (let i = 0; i < 100; i++) {
      if (
        (await rpc.getSignatureStatus(signature))?.confirmationStatus ===
        "finalized"
      )
        return;
      await Bun.sleep(400);
    }
    throw Error("Local transaction did not finalize");
  };
  const verifyFinalizedRows = async () => {
    const rows: Awaited<ReturnType<typeof inspect>>[] = [];
    for (const signature of sent) {
      await waitForFinalized(signature);
      const result = await one(cli(["reconcile", "--signature", signature]));
      assert(["finalized", "failed"].includes(result.stage));
      const db = new Journal(database);
      try {
        rows.push(await inspect(h, db, signature));
      } finally {
        db.close();
      }
    }
    assert.deepEqual(await cli(["pending"]), []);
    for (const [role, key] of [
      ["owner", ownerId],
      ["relayer", payer],
    ] as const) {
      const debit: bigint = rows
        .filter((r) => r.payer === role)
        .reduce((s, row) => s + BigInt(row.payerDebitLamports), 0n);
      assert.equal(await native(key), initial[role] - debit);
    }
    return rows;
  };
  try {
    // Exercise the public demo command, including an actual fee-bearing replay.
    const patient =
      patientOnly || interrupt
        ? await prepareIntent("small-patient", [])
        : await prepareIntent("patient", ["500000000", "500000000", "0"]);
    if (interrupt) {
      const interrupted = await cli(
        [
          "demo",
          ...patient.args,
          ...relayer,
          ...write,
          "--submit-stale-probe",
          "--close-empty",
        ],
        {
          report: (row) => {
            const result = row as Result;
            if (
              result.action === "create" &&
              ["confirmed", "finalized"].includes(result.stage)
            )
              offline();
          },
        },
      );
      assert(ownerOnly && blockedReads === 1 && Array.isArray(interrupted));
      assert.deepEqual(
        interrupted.map((row) => (row as Result).action),
        ["create", "cancel", "recover", "recover", "recover", "demo"],
      );
      assert.equal((interrupted.at(-1) as Result).stage, "incomplete");
      assert.equal(
        ((interrupted.at(-1) as Result).details as { ownerReview: boolean })
          .ownerReview,
        false,
      );
      const exited = await status(patient.mandate);
      assert.equal(exited.mandate.accounting.lifecycle, "cancelled");
      assert.equal(exited.mandate.accounting.raised, "0");
      assert.deepEqual(exited.mandate.accounting.spent, ["0", "0", "0"]);
      assert.equal(exited.recipientBalance, "0");
      assert.deepEqual(
        exited.sources.map((s) => s.vaultBalance),
        [null, null, null],
      );
      const rows = await verifyFinalizedRows();
      assert.deepEqual(
        rows.map((r) => r.action),
        ["create", "cancel", "recover", "recover"],
      );
      assert(
        rows.every(
          (row) => row.payer === "owner" && row.successfulSwapCpis === 0,
        ),
      );
      assert.deepEqual(
        rows
          .slice(2)
          .map((row) => (row.evidence as { returned: string }).returned),
        ["3000000", "3000000"],
      );
      console.log(
        "LOCAL CLI lost market access after funding. It reported an incomplete demo, finalized cancellation and returned both 3-unit deposits without either sale signer or any payer fee.",
      );
      return { rows };
    }
    const demo = await cli([
      "demo",
      ...patient.args,
      ...relayer,
      ...write,
      "--submit-stale-probe",
      "--close-empty",
    ]);
    assert(Array.isArray(demo));
    assert.deepEqual(
      demo.map((x) => (x as Result).action),
      [
        "create",
        "execute",
        "stale-probe",
        "cancel",
        "recover",
        "recover",
        "recover",
      ],
    );
    const partial = await status(patient.mandate);
    assert.equal(partial.mandate.accounting.lifecycle, "cancelled");
    assert.equal(partial.mandate.accounting.spent[2], "0");
    assert(BigInt(partial.remaining) > 0n);
    assert.equal(partial.recipientBalance, partial.mandate.accounting.raised);
    console.error(
      "LOCAL CLI Patient progressed, stale sequence rejected, owner cancelled.",
    );

    if (patientOnly) {
      const rows = await verifyFinalizedRows();
      assert.deepEqual(
        rows.map((r) => r.action),
        ["create", "execute", "stale-probe", "cancel", "recover", "recover"],
      );
      assert.deepEqual(
        partial.sources.map((s) => s.vaultBalance),
        [null, null, null],
      );
      assert.equal(partial.mandate.terms.target, "4000000");
      assert(BigInt(partial.mandate.accounting.raised) >= 1000000n);
      console.error(
        "LOCAL CLI small Patient held Test C, sold",
        partial.mandate.accounting.spent,
        "and returned the remainder. Beneficiary received",
        partial.recipientBalance,
        "minor units.",
      );
      return { rows };
    }
    const complete = await prepareIntent("complete", [
      "300000000",
      "300000000",
      "300000000",
    ]);
    const created = await one(cli(["create", ...complete.args, ...write]));
    assert(["confirmed", "finalized"].includes(created.stage));
    const before = await status(complete.mandate);
    assert.equal(before.recipientBalance, partial.recipientBalance);
    assert.equal(before.mandate.accounting.raised, "0");
    const execute = [
      "execute",
      "--mandate",
      complete.mandate,
      ...relayer,
      ...write,
    ];
    await assert.rejects(
      cli([...execute, "--partial-prefix"]),
      /requires a Patient/,
    );
    let dropped = "";
    const send = rpc.send.bind(rpc);
    rpc.send = async (bytes, beforeDispatch) => {
      dropped = await send(bytes, beforeDispatch);
      throw Error("Test dropped the validator reply");
    };
    try {
      const lost = await one(cli(execute, { pollLimit: 0 }));
      assert.equal(lost.signature, dropped);
      assert.equal(lost.stage, "unknown");
    } finally {
      rpc.send = send;
    }
    const pending = await cli(["pending"]);
    assert(Array.isArray(pending) && pending.length === 1);
    assert.equal((pending[0] as { signature: string }).signature, dropped);
    delete process.env.CLI_PLANNER_KEYPAIR_PATH;
    delete process.env.CLI_RELAYER_KEYPAIR_PATH;
    // Recover exclusively from the finalized ledger after status-cache loss.
    await waitForFinalized(dropped);
    const getStatus = rpc.getSignatureStatus.bind(rpc);
    rpc.getSignatureStatus = async () => null;
    const resumed = await one(
      cli(["reconcile", "--signature", dropped], { pollLimit: 1 }),
    ).finally(() => {
      rpc.getSignatureStatus = getStatus;
    });
    assert.equal(resumed.stage, "finalized");
    assert.equal(resumed.signature, dropped);
    const paid = await status(complete.mandate);
    assert.equal(paid.mandate.accounting.lifecycle, "completed");
    assert.equal(
      BigInt(paid.recipientBalance!) - BigInt(before.recipientBalance!),
      BigInt(paid.mandate.accounting.raised),
    );
    offline();
    await cli([
      "recover",
      "--mandate",
      complete.mandate,
      ...path,
      "--source",
      "all",
      "--close-empty",
      ...write,
    ]);
    const full = await status(complete.mandate);
    assert.deepEqual(full.mandate, paid.mandate);
    console.log(
      "LOCAL CLI Complete reconciled the original transaction after a lost reply.",
    );

    // A donor sends tokens above a funded cap. Refuse DEX/program lookups for
    // any market dependency and remove every CLI setting except the owner key.
    const recovery = await prepareIntent("recovery", ["100000000", "0", "0"]);
    await one(cli(["create", ...recovery.args, ...write]));
    const mint = registry.sources[0].mint;
    const gift = await h.submit(
      "source-donation",
      h.treasury,
      [],
      createTransferCheckedInstruction(
        new PublicKey(deriveAta(h.treasury.publicKey.toBase58(), mint)),
        new PublicKey(mint),
        new PublicKey(deriveAta(recovery.mandate, mint)),
        h.treasury.publicKey,
        7n,
        6,
      ),
    );
    offline();
    const target = ["--mandate", recovery.mandate, ...path];
    const gifted = await status(recovery.mandate);
    assert.equal(gifted.sources[0].vaultBalance, "100000007");
    assert.equal(gifted.sources[0].remainingCap, "100000000");
    await assert.rejects(
      cli(["recover", ...target, "--source", "0", ...write]),
      /Cancel first/,
    );
    await one(cli(["cancel", ...target, ...write]));
    await cli([
      "recover",
      ...target,
      "--source",
      "all",
      "--close-empty",
      ...write,
    ]);
    const returned = await status(recovery.mandate);
    assert.equal(returned.mandate.accounting.lifecycle, "cancelled");
    assert.equal(returned.mandate.accounting.raised, "0");
    assert.equal(returned.recipientBalance, paid.recipientBalance);
    assert.equal(
      BigInt(returned.sources[0].walletBalance!) -
        BigInt(gifted.sources[0].walletBalance!),
      100000007n,
    );
    for (const s of [partial, full, returned])
      assert.deepEqual(
        s.sources.map((x) => x.vaultBalance),
        [null, null, null],
      );
    assert.equal(prices, 3);
    assert.equal(sent.size, 14);
    console.log(
      "LOCAL CLI owner-only recovery returned all inventory including a donation.",
    );

    const rows = await verifyFinalizedRows();
    const wallet = [1000000000n, 1000000000n, 1000000000n];
    const trades = rows.filter((row) => row.action === "execute");
    assert.equal(trades.length, 2);
    const flows = [partial, full].map((summary, i) => {
      const { terms, accounting, address } = summary.mandate;
      const { receipt } = z
        .object({ receipt: ExecutionReceiptSchema })
        .parse(trades[i].evidence);
      assert.equal(receipt.kind, i === 0 ? "partial" : "complete");
      assert.equal(receipt.legs.length, i === 0 ? 1 : 3);
      assert.equal(receipt.mandate, address);
      assert.equal(receipt.raisedBefore, "0");
      assert.equal(receipt.raisedAfter, accounting.raised);
      assert.equal(accounting.sequence, "1");
      for (const j of SOURCE_INDICES) {
        const leg = receipt.legs.find((l) => l.sourceIndex === j);
        assert.equal(accounting.spent[j], leg?.debit ?? "0");
        if (leg)
          assert(
            BigInt(leg.credit) >=
              BigInt(minimumReceipt(leg.debit, terms.floors[j])),
          );
        wallet[j] -= BigInt(accounting.spent[j]);
        assert.equal(summary.sources[j].walletBalance, String(wallet[j]));
      }
      return {
        mode: terms.mode,
        target: terms.target,
        surplus: terms.surplus,
        caps: terms.caps,
        floors: terms.floors,
        settlementBefore: i === 0 ? "0" : partial.recipientBalance,
        settlementAfter: summary.recipientBalance,
        receipt,
        lifecycle: accounting.lifecycle,
        recoveredVaults: summary.sources.map((s) => s.vaultBalance),
      };
    });
    return {
      scope:
        "Isolated loopback validator, synthetic genesis, ephemeral CLI key files and synthetic reference responses. No live devnet or CoinGecko claim.",
      checkedAt: new Date().toISOString(),
      genesis: h.genesis,
      programHash: h.programHash,
      cpmmHash: h.cpmmHash,
      owner: ownerId,
      planner: plannerId,
      appPlanner,
      recipient,
      relayer: payer,
      flows,
      rows,
      journalRestart: {
        lostReply: dropped,
        reconciled: resumed.signature,
        byFinalizedHistoryOnly: true,
        pending: 0,
      },
      recovery: {
        mandate: recovery.mandate,
        donationSignature: gift.signature,
        donated: "7",
        returned: "100000007",
        raised: returned.mandate.accounting.raised,
        vaults: returned.sources.map((s) => s.vaultBalance),
      },
    };
  } finally {
    globalThis.fetch = original;
  }
}

if (import.meta.main) {
  const interrupt = process.argv.includes("--interrupt-after-funding");
  assert(!interrupt || !process.argv.includes("--record"));
  const evidence = await withLocalValidator(
    {
      ownerSourceAmount: 1000000000n,
      treasurySourceAmount: 7n,
      freezeTable: true,
    },
    (h) => exercise(h, false, interrupt),
  );
  if (process.argv.includes("--record"))
    await Bun.write(
      "artifacts/cli-local.json",
      JSON.stringify(evidence, null, 2) + "\n",
    );
  console.log(
    "LOCAL CLI finalized",
    evidence.rows.length,
    "CLI signatures with matching payer balances and no unresolved entries.",
  );
}
