import { expect, test } from "bun:test";
import { base58, base64 } from "@scure/base";
import {
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  TOKEN_PROGRAM,
  type AccountRead,
} from "@foliocash/contracts";
import {
  account,
  key,
  mandate,
  registry,
  execute,
  lookupFixture,
  payer,
  planner,
  blockhash,
} from "./fixtures";
import {
  buildTransaction,
  sdk,
  verifySignedTransaction,
  verifyLookupTableAccount,
  deriveAta,
  encodeMandate,
  decodeExecutionRecord,
  readExecutionReceipt,
  readFinalizedSales,
} from "../src";

async function fixture(v0 = true, partial = false) {
  const r = registry(),
    p = execute(v0 ? 3 : 2),
    m = mandate(r);
  m.terms = structuredClone(m.terms);
  p.legs.forEach((l) => {
    l.amountIn = "260000000";
  });
  m.terms.target = partial ? "750000000" : "500000000";
  if (partial) p.kind = "partial";
  const raw = lookupFixture(r);
  const table = verifyLookupTableAccount(raw, raw.address);
  if (v0) r.clientMetadata = { lookupTableAddress: raw.address };
  const tx = buildTransaction({
    feePayer: payer.publicKey.toBase58(),
    blockhash,
    instructions: [sdk.buildExecuteBatchInstruction(r, m, p)],
    lookupTable: v0 ? table : undefined,
    computeUnitLimit: 400000,
  });
  tx.sign([payer, planner]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  const loaded =
    tx.message.version === 0
      ? tx.message.resolveAddressTableLookups([table])
      : { writable: [], readonly: [] };
  const keys = [
    ...tx.message.staticAccountKeys,
    ...loaded.writable,
    ...loaded.readonly,
  ].map((k) => k.toBase58());
  const index = (x: string) => {
    const i = keys.indexOf(x);
    if (i < 0) throw Error(x);
    return String(i);
  };
  const before = "9007199254740993000";
  const event = new Uint8Array(58 + 17 * 2);
  event.set(new TextEncoder().encode("FLCRCP01"));
  event.set(base58.decode(m.address), 8);
  event.set([partial ? 0 : 1, 2], 56);
  const dataView = new DataView(event.buffer);
  const logMessages = ["Program " + r.programAddress + " invoke [1]"];
  const balances: {
    address: string;
    mint: string;
    authority: string;
    start: bigint;
    delta: bigint;
  }[] = [
    {
      address: m.recipientAta,
      mint: r.settlementMint,
      authority: m.recipient,
      start: BigInt(before),
      delta: 500000000n,
    },
  ];
  const inner = [];
  const latest = structuredClone(m);
  latest.accounting = {
    lifecycle: partial ? "active" : "completed",
    sequence: "1",
    spent: ["0", "0", "0"],
    raised: "500000000",
  };
  for (const [i, leg] of p.legs.entries()) {
    const s = r.sources[leg.sourceIndex],
      vault = deriveAta(m.address, s.mint);
    const debit = i === 2 ? 0n : BigInt(leg.amountIn),
      credit = i === 2 ? 0n : 250000000n;
    balances.push(
      {
        address: vault,
        mint: s.mint,
        authority: m.address,
        start: 600000000n,
        delta: -debit,
      },
      {
        address: s.sourceVault,
        mint: s.mint,
        authority: CPMM_AUTHORITY,
        start: 10000000000n,
        delta: debit,
      },
      {
        address: s.settlementVault,
        mint: r.settlementMint,
        authority: CPMM_AUTHORITY,
        start: 10000000000n,
        delta: -credit,
      },
    );
    if (i === 2) continue;
    latest.accounting.spent[leg.sourceIndex] = leg.amountIn;
    event[58 + 17 * i] = leg.sourceIndex;
    dataView.setBigUint64(59 + 17 * i, debit, true);
    dataView.setBigUint64(67 + 17 * i, credit, true);
    logMessages.push(
      "Program " + CPMM_PROGRAM + " invoke [2]",
      "Program data: AQIDBA==",
      "Program " + TOKEN_PROGRAM + " invoke [3]",
      "Program " + TOKEN_PROGRAM + " success",
      "Program " + CPMM_PROGRAM + " success",
    );
    const data = new Uint8Array(24);
    data.set([143, 190, 90, 218, 196, 30, 51, 222]);
    const view = new DataView(data.buffer);
    view.setBigUint64(8, debit, true);
    view.setBigUint64(16, BigInt(leg.minOut), true);
    const accounts = [
      m.address,
      CPMM_AUTHORITY,
      s.ammConfig,
      s.pool,
      vault,
      m.recipientAta,
      s.sourceVault,
      s.settlementVault,
      TOKEN_PROGRAM,
      TOKEN_PROGRAM,
      s.mint,
      r.settlementMint,
      s.observation,
    ].map(index);
    inner.push({
      stackHeight: "2",
      programIdIndex: index(CPMM_PROGRAM),
      accounts,
      data: base58.encode(data),
    });
  }
  logMessages.push(
    "Program data: " + base64.encode(event),
    "Program " + r.programAddress + " success",
  );
  function rows(post: boolean) {
    return balances.map((b) => ({
      accountIndex: index(b.address),
      mint: b.mint,
      owner: b.authority,
      programId: TOKEN_PROGRAM,
      uiTokenAmount: {
        amount: String(b.start + (post ? b.delta : 0n)),
        decimals: "6",
      },
    }));
  }
  const result = {
    slot: "80",
    transaction: [base64.encode(bytes), "base64"],
    meta: {
      err: null as unknown,
      logMessages,
      loadedAddresses: {
        writable: loaded.writable.map((k) => k.toBase58()),
        readonly: loaded.readonly.map((k) => k.toBase58()),
      },
      preTokenBalances: rows(false),
      postTokenBalances: rows(true),
      innerInstructions: [{ index: "1", instructions: inner }],
    },
  };
  const req = {
    signature,
    registry: r,
    mandate: m,
    params: p,
    transactionBytes: bytes,
  };
  const rpc = {
    assertDevnet: async () => {},
    request: async () => result,
    getAccount: async (address: string): Promise<AccountRead | null> =>
      address === m.address
        ? account(m.address, encodeMandate(latest), r.programAddress)
        : address === raw.address
          ? raw
          : null,
  };
  return {
    rpc,
    req,
    result,
    latest,
    event,
    keys,
    read: () => readExecutionReceipt(rpc, req),
  };
}

async function recent(v0: boolean, partial: boolean) {
  const f = await fixture(v0, partial);
  const { latest, req, result } = f;
  const row = {
    signature: req.signature,
    slot: result.slot,
    confirmationStatus: "finalized",
    err: null as unknown,
  };
  const rows = [row];
  const landed = new Map([[row.signature, result]]);
  const fetched: string[] = [];
  const rpc = {
    ...f.rpc,
    request: async (method: string, params?: readonly unknown[]) => {
      if (method === "getSignaturesForAddress") {
        expect(params).toEqual([
          latest.address,
          { commitment: "finalized", minContextSlot: 100n, limit: 12 },
        ]);
        return rows;
      }
      expect(method).toBe("getTransaction");
      const signature = String(params?.[0]);
      expect(params?.[1]).toEqual({
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      });
      fetched.push(signature);
      return landed.get(signature) ?? null;
    },
  };
  return {
    ...f,
    rows,
    row,
    landed,
    fetched,
    verify: () => readFinalizedSales(rpc, latest, req.registry),
  };
}

test("direct history checks signed legacy and lookup sales even after cancellation and ignores rejected attempts", async () => {
  for (const v0 of [false, true]) {
    const f = await recent(v0, !v0);
    if (!v0) f.latest.accounting.lifecycle = "cancelled";
    f.rows.unshift({
      ...f.row,
      err: { InstructionError: [1, "Custom"] },
      signature: base58.encode(new Uint8Array(64)),
    });
    const receipt = await f.read();
    if (!receipt) throw Error("Missing reference receipt");
    expect(await f.verify()).toEqual([receipt]);
    expect(f.fetched).toEqual([f.req.signature]);
  }
});

test("unfinalized, missing, altered and unrelated transaction effects cannot supply a direct receipt", async () => {
  const f = await recent(true, false);
  f.row.confirmationStatus = "confirmed";
  await expect(f.verify()).rejects.toThrow();
  f.row.confirmationStatus = "finalized";
  f.row.slot = "79";
  await expect(f.verify()).rejects.toThrow();
  f.row.slot = "80";
  f.landed.clear();
  await expect(f.verify()).rejects.toThrow();
  f.landed.set(f.req.signature, (await fixture(false)).result);
  await expect(f.verify()).rejects.toThrow();
  f.landed.set(f.req.signature, f.result);
  f.result.meta.postTokenBalances[0].uiTokenAmount.amount = "500000000";
  await expect(f.verify()).rejects.toThrow();
  f.rows.length = 0;
  await expect(f.verify()).rejects.toThrow();
  f.rows.push(...Array(13).fill(f.row));
  await expect(f.verify()).rejects.toThrow();
});

test("direct history reconstructs two same-slot sales by sequence and refuses gaps or duplicate signatures", async () => {
  const f = await recent(false, true);
  const { req, latest, result } = f;
  latest.terms.caps = ["600000000", "600000000", "500000000"];
  latest.terms.target = "1000000000";
  const tx = buildTransaction({
    feePayer: payer.publicKey.toBase58(),
    blockhash,
    instructions: [
      sdk.buildExecuteBatchInstruction(req.registry, latest, {
        ...req.params,
        expectedSequence: "1",
      }),
    ],
    computeUnitLimit: 400000,
  });
  tx.sign([payer, planner]);
  const bytes = tx.serialize();
  const signature = await verifySignedTransaction(bytes);
  const second = structuredClone(result);
  second.transaction[0] = base64.encode(bytes);
  const event = f.event.slice();
  const view = new DataView(event.buffer);
  view.setBigUint64(40, 1n, true);
  view.setBigUint64(48, 500000000n, true);
  const logs = second.meta.logMessages;
  logs[logs.length - 2] = "Program data: " + base64.encode(event);
  for (const [index, balance] of second.meta.preTokenBalances.entries()) {
    const post = second.meta.postTokenBalances[index].uiTokenAmount;
    const change = BigInt(post.amount) - BigInt(balance.uiTokenAmount.amount);
    balance.uiTokenAmount.amount = post.amount;
    post.amount = String(BigInt(post.amount) + change);
  }
  f.landed.set(signature, second);
  latest.accounting = {
    lifecycle: "completed",
    sequence: "2",
    raised: "1000000000",
    spent: ["520000000", "520000000", "0"],
  };
  await expect(f.verify()).rejects.toThrow();
  f.rows.push({ ...f.row, signature });
  for (let order = 0; order < 2; order++) {
    const verified = await f.verify();
    expect(verified.map((r) => r.signature)).toEqual([
      req.signature,
      signature,
    ]);
    expect(verified.map((r) => r.raisedAfter)).toEqual([
      "500000000",
      "1000000000",
    ]);
    f.rows.reverse();
  }
  f.rows.unshift(f.row);
  await expect(f.verify()).rejects.toThrow();
});

test("a transaction mentioning this account while executing a foreign mandate does not displace a valid sale", async () => {
  const f = await recent(false, true);
  const original = f.req.mandate;
  const { owner, planner: signer, recipient, terms } = original;
  const foreign = mandate(f.req.registry, {
    owner,
    planner: signer,
    recipient,
    terms,
    nonceHex: "99".repeat(16),
  });
  const ix = sdk.buildExecuteBatchInstruction(
    f.req.registry,
    foreign,
    f.req.params,
  );
  const tx = buildTransaction({
    feePayer: payer.publicKey.toBase58(),
    blockhash,
    instructions: [
      ix,
      {
        programAddress: key("other"),
        data: Uint8Array.of(1),
        accounts: [
          { address: original.address, writable: false, signer: false },
        ],
      },
    ],
  });
  tx.sign([payer, planner]);
  const bytes = tx.serialize();
  const signature = await verifySignedTransaction(bytes);
  const unrelated = structuredClone(f.result);
  unrelated.transaction[0] = base64.encode(bytes);
  f.rows.unshift({ ...f.row, signature });
  f.landed.set(signature, unrelated);
  const receipt = await f.read();
  if (!receipt) throw Error("Missing reference receipt");
  expect(await f.verify()).toEqual([receipt]);
  expect(f.fetched).toEqual([signature, f.req.signature]);
});

test("the local SVM swap log decodes to the program's actual observed effects", () => {
  // Captured from the T06 local fixture using the devnet CPMM binary. This is not a devnet receipt.
  const sample = base64.decode(
    "RkxDUkNQMDFmAidOohQ+CmCyldIZrcQQCrWnEB8HHb+sibWtvCgj3gAAAAAAAAAAAAAAAAAAAAAAAQAA4fUFAAAAAKoI8gUAAAAA",
  );
  expect(decodeExecutionRecord(sample)).toMatchObject({
    mandate: "7sCVQcH3Kxa4vHsUbhFc2q2nnLuLyjfB6wLgVFAWNrpV",
    raisedBefore: "0",
    raisedAfter: "99748010",
    sequenceBefore: "0",
    sequenceAfter: "1",
    kind: "partial",
    legs: [{ sourceIndex: 0, debit: "100000000", credit: "99748010" }],
  });
  for (let i = 0; i < sample.length; i++)
    expect(() => decodeExecutionRecord(sample.subarray(0, i))).toThrow();
});
test("legacy and v0 receipts bind signed message, prefix, nested swaps and only new cash", async () => {
  for (const v0 of [true, false]) {
    const { read, req, rpc } = await fixture(v0);
    const receipt = await read();
    expect(receipt?.raisedAfter).toBe("500000000");
    expect(receipt?.legs.length).toBe(2);
    expect(receipt?.signature).toBe(req.signature);
    expect(
      await readExecutionReceipt({ ...rpc, request: async () => null }, req),
    ).toBeNull();
  }
});
test("execution receipts reject an extra payer token row or unexpected lookup keys", async () => {
  for (const v0 of [true, false]) {
    const { result, read } = await fixture(v0);
    for (const rows of [
      result.meta.preTokenBalances,
      result.meta.postTokenBalances,
    ]) {
      rows.push({ ...rows[0], accountIndex: "0" });
      await expect(read()).rejects.toThrow();
      rows.pop();
    }
    result.meta.loadedAddresses.writable.push(payer.publicKey.toBase58());
    await expect(read()).rejects.toThrow();
  }
});
test("a dedicated relayer requires positive bounded fees and no other native effects across all resolved keys", async () => {
  const { rpc, req, result, keys } = await fixture();
  const feeLimit = { payer: payer.publicKey.toBase58(), maxLamports: "10000" };
  const read = () => readExecutionReceipt(rpc, { ...req, feeLimit });
  await expect(read()).rejects.toThrow();
  const preBalances = keys.map(() => "20001");
  const postBalances = [...preBalances];
  postBalances[0] = "10001";
  Object.assign(result.meta, { fee: "10000", preBalances, postBalances });
  expect((await read())?.slot).toBe(result.slot);
  Object.assign(result.meta, { postBalances: postBalances.slice(0, -1) });
  await expect(read()).rejects.toThrow("relayer");
  Object.assign(result.meta, { fee: "0", postBalances: preBalances });
  await expect(read()).rejects.toThrow("relayer");
  Object.assign(result.meta, { fee: "10000", postBalances });
  postBalances[1] = "20000";
  postBalances[2] = "20002";
  await expect(read()).rejects.toThrow("relayer");
  postBalances[1] = postBalances[2] = "20001";
  postBalances[0] = "10000";
  await expect(read()).rejects.toThrow("relayer");
  Object.assign(result.meta, { fee: "10001" });
  await expect(read()).rejects.toThrow("relayer");
  postBalances[0] = "10001";
  Object.assign(result.meta, { fee: "10000" });
  feeLimit.payer = planner.publicKey.toBase58();
  await expect(read()).rejects.toThrow("relayer");
});
test("a receipt with contradictory transaction status is rejected", async () => {
  const { read, result } = await fixture(false);
  Object.assign(result.meta, { status: { Err: "AccountInUse" } });
  await expect(read()).rejects.toThrow("Conflicting execution status");
  Object.assign(result.meta, { status: { Ok: null } });
  expect((await read())?.slot).toBe(result.slot);
});
test("a later mandate read requires positive debits and credits for every additional sequence", async () => {
  const { read, latest } = await fixture(false, true);
  const a = latest.accounting;
  expect((await read())?.sequenceAfter).toBe("1");
  a.sequence = "2";
  a.raised = "500000001";
  await expect(read()).rejects.toThrow("Onchain accounting");
  a.spent[1] = "260000001";
  expect((await read())?.raisedAfter).toBe("500000000");
  a.sequence = "3";
  await expect(read()).rejects.toThrow("Onchain accounting");
  a.spent[1] = "260000002";
  await expect(read()).rejects.toThrow("Onchain accounting");
  a.raised = "500000002";
  a.lifecycle = "cancelled";
  expect((await read())?.sequenceAfter).toBe("1");
});
test("foreign, duplicate, missing, failed and truncated logs never become committed receipts", async () => {
  const { read, result } = await fixture();
  const meta = result.meta,
    logs = meta.logMessages,
    event = logs.at(-2)!;
  meta.err = { InstructionError: [1, "Custom"] };
  await expect(read()).rejects.toThrow();
  meta.err = null;
  for (const changed of [
    [...logs.slice(0, -1)],
    [...logs.slice(0, -2), logs.at(-1)!],
    [...logs.slice(0, -1), event, logs.at(-1)!],
    [event, ...logs],
    [...logs.slice(0, 2), event, ...logs.slice(2)],
    [logs[0], ...logs.slice(2)],
    ["Program " + key("foreign") + " invoke [1]", ...logs.slice(1)],
    [...logs, "Log truncated"],
    [...logs.slice(0, -2), "Program log: " + event, logs.at(-1)!],
  ]) {
    meta.logMessages = changed;
    await expect(read()).rejects.toThrow();
  }
});
test("receipt rejects mismatched amount, role, swap minimum, lookup, account state, slot or signature", async () => {
  const { read, result, req, latest } = await fixture();
  for (const row of result.meta.postTokenBalances) {
    const original = row.uiTokenAmount.amount;
    row.uiTokenAmount.amount = String(BigInt(original) + 1n);
    await expect(read()).rejects.toThrow();
    row.uiTokenAmount.amount = original;
  }
  const inner = result.meta.innerInstructions[0].instructions[0];
  const data = base58.decode(inner.data);
  data[16] ^= 1;
  inner.data = base58.encode(data);
  await expect(read()).rejects.toThrow();
  data[16] ^= 1;
  inner.data = base58.encode(data);
  inner.accounts.reverse();
  await expect(read()).rejects.toThrow();
  inner.accounts.reverse();
  result.meta.loadedAddresses.writable.reverse();
  await expect(read()).rejects.toThrow();
  result.meta.loadedAddresses.writable.reverse();
  latest.accounting.spent[0] = "0";
  await expect(read()).rejects.toThrow();
  latest.accounting.spent[0] = req.params.legs[0].amountIn;
  latest.terms.surplus = "5000000";
  await expect(read()).rejects.toThrow();
  latest.terms.surplus = req.mandate.terms.surplus;
  result.slot = "310";
  await expect(read()).rejects.toThrow();
  result.slot = "80";
  req.params.legs.reverse();
  await expect(read()).rejects.toThrow();
  req.params.legs.reverse();
  expect((await read())?.legs.length).toBe(2);
  const bytes = req.transactionBytes.slice();
  bytes[1] ^= 1;
  req.transactionBytes = bytes;
  result.transaction[0] = base64.encode(bytes);
  await expect(read()).rejects.toThrow();
});
test("a success log cannot mask skipped work or an immutable floor violation", async () => {
  const { read, result, event } = await fixture();
  const index = result.meta.logMessages.length - 2;
  const changed = event.slice();
  changed[57] = 1;
  result.meta.logMessages[index] =
    "Program data: " + base64.encode(changed.subarray(0, 75));
  await expect(read()).rejects.toThrow();
  const v = new DataView(event.buffer);
  v.setBigUint64(67, 249999999n, true);
  v.setBigUint64(84, 250000001n, true);
  result.meta.logMessages[index] = "Program data: " + base64.encode(event);
  await expect(read()).rejects.toThrow();
});
