// Offline, synthetic signed transactions and a read-only in-memory RPC. The
// fixture identities, genesis response and prices have no live standing.
import { expect, test } from "bun:test";
import {
  PublicKey,
  type Keypair,
  type VersionedTransaction,
} from "@solana/web3.js";
import {
  ATA_PROGRAM,
  CREATE_COMPUTE_LIMIT,
  DEVNET_GENESIS_HASH,
  TOKEN_PROGRAM,
  encodeMandate,
  encodeRegistry,
  type AccountRead,
  type CreateMandateParams,
  type ExecutionReceipt,
  type InstructionPlan,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  sdk,
  deriveAta,
  buildTransaction,
  decodeTransaction,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { grantTx } from "../../apps/worker/src/grants";
import { r, b, treasury } from "../../apps/worker/tests/fixtures";
import {
  account,
  create,
  mandate,
  owner,
  payer,
  planner,
  recipient,
  signer,
  key,
  blockhash,
} from "../../packages/sdk/tests/fixtures";
import {
  CliJourneyEvidenceSchema,
  JourneyEvidenceSchema,
  verifyCliJourney,
  verifyCliJourneyTerminal,
  verifyJourneys,
} from "../evidence/journey";

type TokenBalance = {
  accountIndex: string;
  owner: string;
  mint: string;
  programId: string;
  uiTokenAmount: { amount: string; decimals: string };
};
function result(tx: VersionedTransaction, slot: string) {
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const index = (address: string) => {
    const i = keys.indexOf(address);
    if (i < 0) throw Error("Missing fixture account");
    return i;
  };
  const fee = 5000n * BigInt(tx.signatures.length);
  const meta = {
    err: null as unknown,
    status: { Ok: null } as unknown,
    fee: String(fee),
    computeUnitsConsumed: "40000",
    logMessages: [] as string[],
    preBalances: keys.map(() => "100000000"),
    postBalances: keys.map(() => "100000000"),
    preTokenBalances: [] as TokenBalance[],
    postTokenBalances: [] as TokenBalance[],
  };
  const native = (address: string, from: bigint, to: bigint) => {
    const i = index(address);
    meta.preBalances[i] = String(from);
    meta.postBalances[i] = String(to);
  };
  native(keys[0], 100000000n, 100000000n - fee);
  function token(
    owner: string,
    mint: string,
    from: bigint | null,
    to: bigint | null,
    address = deriveAta(owner, mint),
  ) {
    const row = (quantity: bigint) => ({
      accountIndex: String(index(address)),
      owner,
      mint,
      programId: TOKEN_PROGRAM,
      uiTokenAmount: { amount: String(quantity), decimals: "6" },
    });
    if (from !== null) meta.preTokenBalances.push(row(from));
    if (to !== null) meta.postTokenBalances.push(row(to));
  }
  const base64 = Buffer.from(tx.serialize()).toString("base64");
  const raw = { slot, transaction: [base64, "base64"], meta };
  return { token, native, raw };
}
async function fixtures({
  twoPartials = false,
  independentRecovery = false,
  alternateRecipient = false,
  allAppCaps = false,
  cliDemo = false,
  cliBeneficiary = recipient.publicKey.toBase58(),
  cliSequence = "0",
  cliExpiry = "100",
  cliComputeLimit = 400000,
} = {}) {
  const rpc = new DevnetRpc("https://offline.invalid", {
    fetch: async () => {
      throw Error("Network prohibited");
    },
  });
  const records = new Map<string, ReturnType<typeof result>["raw"]>();
  const accounts = new Map<string, AccountRead>();
  for (const address of [r.programAddress, TOKEN_PROGRAM, ATA_PROGRAM])
    accounts.set(address, {
      ...account(address, new Uint8Array()),
      executable: true,
    });
  accounts.set(
    r.address,
    account(r.address, encodeRegistry(r), r.programAddress),
  );
  for (const mint of [r.settlementMint, ...r.sources.map((s) => s.mint)]) {
    const bytes = new Uint8Array(82);
    bytes.set([6, 1], 44);
    accounts.set(mint, account(mint, bytes));
  }
  const state = {
    genesis: String(DEVNET_GENESIS_HASH),
    pending: "",
    missingStatus: false,
  };
  rpc.request = async (method, params) => {
    if (method === "getGenesisHash") return state.genesis;
    if (method !== "getTransaction" || !params) throw Error("Unexpected RPC");
    const [signature, options] = params;
    expect(options).toEqual({
      encoding: "base64",
      commitment: "finalized",
      maxSupportedTransactionVersion: 0,
    });
    return records.get(String(signature)) ?? null;
  };
  rpc.getSignatureStatus = async (sig) => {
    const raw = records.get(sig);
    return !raw || state.missingStatus
      ? null
      : {
          slot: raw.slot,
          confirmationStatus: state.pending === sig ? "confirmed" : "finalized",
          err: raw.meta.err,
        };
  };
  rpc.getAccount = async (address, options) => {
    expect(options?.commitment).toBe("finalized");
    return accounts.get(address) ?? null;
  };
  rpc.getMultipleAccounts = async (addresses, options) => {
    expect(options?.commitment).toBe("finalized");
    return {
      contextSlot: "100",
      accounts: addresses.map((a) => accounts.get(a) ?? null),
    };
  };
  async function add(tx: VersionedTransaction, ...signers: Keypair[]) {
    tx.sign(signers);
    const slot = String(records.size + 1),
      bytes = tx.serialize(),
      signature = await verifySignedTransaction(bytes);
    const t = result(tx, slot);
    records.set(signature, t.raw);
    return { ...t, ref: { signature, slot }, size: bytes.length };
  }
  const appOwner = owner.publicKey.toBase58();
  const starter = await add(grantTx(appOwner, r, b, blockhash), treasury);
  starter.native(appOwner, 0n, BigInt(b.grantLamports));
  starter.native(
    b.grantTreasury,
    100000000n,
    100000000n - BigInt(b.grantLamports) - 3005000n,
  );
  for (const { mint } of r.sources) {
    starter.token(b.grantTreasury, mint, 1000000000n, 500000000n);
    starter.token(appOwner, mint, null, 500000000n);
    starter.native(deriveAta(appOwner, mint), 0n, 750000n);
  }
  starter.native(deriveAta(appOwner, r.settlementMint), 0n, 750000n);
  starter.token(appOwner, r.settlementMint, null, 0n);
  const cliRelayer = signer("cli relayer");
  const actors: { [name: string]: ReturnType<typeof mandate> } = {};
  async function flow(name: "patient" | "completeOnly" | "cli", nth: string) {
    const cli = name === "cli",
      partial = name === "patient" || (cli && cliDemo),
      feePayer = cli ? cliRelayer : payer,
      origin = cli ? signer("cli owner") : owner,
      agent = cli ? signer("cli planner") : planner;
    const wallet = origin.publicKey.toBase58(),
      beneficiary = cli
        ? cliBeneficiary
        : alternateRecipient && partial
          ? signer("app payout").publicKey.toBase58()
          : wallet;
    const terms: CreateMandateParams["terms"] = {
      ...create.terms,
      mode: partial ? "patient" : "complete_only",
      target: "89000000",
      surplus: "1000000",
      caps: ["100000000", "0", "0"],
      floors: [
        { num: "19", den: "20" },
        { num: "0", den: "1" },
        { num: "0", den: "1" },
      ],
    };
    const extraCaps: (1 | 2)[] =
      cli && cliDemo ? [1] : !cli && allAppCaps ? [1, 2] : [];
    for (const i of extraCaps) {
      terms.caps[i] = "1000000";
      terms.floors[i] = { num: "19", den: "20" };
    }
    const intent = {
      owner: wallet,
      recipient: beneficiary,
      planner: agent.publicKey.toBase58(),
      nonceHex: nth.repeat(16),
      terms,
    };
    const m = mandate(r, intent);
    actors[name] = m;
    const vault = m.address,
      s = r.sources[0],
      mint = s.mint;
    const ownerTx = (ix: InstructionPlan, setup = false) => {
      const legacy = cli || (!setup && independentRecovery);
      return add(
        buildTransaction({
          blockhash,
          instructions: [ix],
          feePayer: wallet,
          computeUnitLimit: legacy
            ? 400000
            : setup
              ? CREATE_COMPUTE_LIMIT
              : 200000,
          priorityFeeMicroLamports: 0n,
          version: legacy ? "legacy" : 0,
        }),
        origin,
      );
    };
    const start = await ownerTx(
      sdk.buildCreateAndFundInstruction(r, intent),
      true,
    );
    start.token(wallet, mint, 500000000n, 400000000n);
    start.token(vault, mint, null, 100000000n);
    start.native(
      wallet,
      10000000n,
      7945000n - 750000n * BigInt(extraCaps.length),
    );
    start.native(deriveAta(vault, mint), 0n, 750000n);
    start.native(vault, 0n, 1300000n);
    // A grant attests to inventory earlier. Only the owner's actual setup
    // rows can demonstrate a positive protected holding at authorization.
    for (const i of extraCaps) {
      const other = r.sources[i].mint;
      start.token(wallet, other, 500000000n, 499000000n);
      start.token(vault, other, null, 1000000n);
      start.native(deriveAta(vault, other), 0n, 750000n);
    }
    if (!extraCaps.length) {
      start.token(wallet, r.sources[1].mint, 500000000n, 500000000n);
    }
    const prior = 9007199254740993n;
    start.token(beneficiary, r.settlementMint, prior, prior);
    const fills: ExecutionReceipt[] = [];
    let spent = 0n,
      raised = 0n;
    for (const debit of partial
      ? twoPartials
        ? [30000000n, 20000000n]
        : [50000000n]
      : [90000000n]) {
      const seq = BigInt(fills.length),
        credit = debit - 1000000n;
      const kind = partial ? ("partial" as const) : ("complete" as const);
      const params = {
        expectedSequence: cli ? cliSequence : String(seq),
        validUntilSlot: cli ? cliExpiry : "100",
        kind,
        legs: [
          {
            sourceIndex: 0 as const,
            amountIn: String(debit),
            minOut: String(credit),
          },
        ],
      };
      const sale = await add(
        buildTransaction({
          blockhash,
          instructions: [sdk.buildExecuteBatchInstruction(r, m, params)],
          feePayer: feePayer.publicKey.toBase58(),
          computeUnitLimit: cli ? cliComputeLimit : 600000,
          priorityFeeMicroLamports: 0n,
        }),
        feePayer,
        agent,
      );
      const event = Buffer.alloc(75);
      event.write("FLCRCP01");
      event.set(new PublicKey(vault).toBytes(), 8);
      event.writeBigUInt64LE(seq, 40);
      event.writeBigUInt64LE(raised, 48);
      event.set([partial ? 0 : 1, 1, 0], 56);
      event.writeBigUInt64LE(debit, 59);
      event.writeBigUInt64LE(credit, 67);
      sale.raw.meta.logMessages = [
        "Program " + r.programAddress + " invoke [1]",
        "Program " + r.cpmmProgram + " invoke [2]",
        "Program " + r.cpmmProgram + " success",
        "Program data: " + event.toString("base64"),
        "Program " + r.programAddress + " success",
      ];
      sale.token(
        beneficiary,
        r.settlementMint,
        prior + raised,
        prior + raised + credit,
      );
      sale.token(vault, mint, 100000000n - spent, 100000000n - spent - debit);
      sale.token(
        r.cpmmAuthority,
        mint,
        10000000000n + spent,
        10000000000n + spent + debit,
        s.sourceVault,
      );
      sale.token(
        r.cpmmAuthority,
        r.settlementMint,
        10000000000n - raised,
        10000000000n - raised - credit,
        s.settlementVault,
      );
      const receipt = {
        ...sale.ref,
        mandate: vault,
        kind,
        sequenceBefore: String(seq),
        sequenceAfter: String(seq + 1n),
        raisedBefore: String(raised),
        raisedAfter: String(raised + credit),
        legs: [
          {
            sourceIndex: 0 as const,
            debit: String(debit),
            credit: String(credit),
          },
        ],
      };
      fills.push(receipt);
      spent += debit;
      raised += credit;
    }
    const cancellation = partial
      ? (await ownerTx(sdk.buildCancelInstruction(m))).ref
      : null;
    m.accounting = {
      sequence: String(fills.length),
      raised: String(raised),
      spent: [String(spent), "0", "0"],
      lifecycle: partial ? "cancelled" : "completed",
    };
    accounts.set(vault, account(vault, encodeMandate(m), r.programAddress));
    const ret = await ownerTx(sdk.buildRecoverInstruction(r, m, 0, true));
    const returned = 100000000n - spent + (cli ? 7n : 0n);
    ret.token(vault, mint, returned, null);
    ret.token(wallet, mint, 400000000n, 400000000n + returned);
    ret.native(deriveAta(vault, mint), 750000n, 0n);
    ret.native(wallet, 5000000n, 5745000n);
    const recoveries = [
      { ...ret.ref, sourceIndex: 0, returned: String(returned) },
    ];
    for (const i of extraCaps) {
      const other = r.sources[i].mint;
      const extra = await ownerTx(sdk.buildRecoverInstruction(r, m, i, true));
      extra.token(vault, other, 1000000n, null);
      extra.token(wallet, other, 499000000n, 500000000n);
      extra.native(deriveAta(vault, other), 750000n, 0n);
      extra.native(wallet, 5000000n, 5745000n);
      recoveries.push({ ...extra.ref, sourceIndex: i, returned: "1000000" });
    }
    return {
      mandate: vault,
      setup: { ...start.ref, bytes: start.size, signatures: 1 },
      fills,
      cancellation,
      recoveries,
    };
  }
  const patient = await flow("patient", "01"),
    completeOnly = await flow("completeOnly", "02"),
    cli = await flow("cli", "03");
  const input = JourneyEvidenceSchema.parse({
    version: 1,
    genesisHash: DEVNET_GENESIS_HASH,
    programAddress: r.programAddress,
    registryHash: r.registryHash,
    patient: {
      ...patient,
      grant: starter.ref,
      ...(alternateRecipient
        ? { confirmedRecipient: actors.patient.recipient }
        : {}),
    },
    completeOnly: { ...completeOnly, grant: starter.ref },
    cli: {
      ...cli,
      relayer: cliRelayer.publicKey.toBase58(),
      maxAttemptFeeLamports: "10000",
    },
  });
  const config = {
    genesisHash: DEVNET_GENESIS_HASH,
    registry: r,
    planner: b.planner,
  } as const;
  const verify = () =>
    verifyJourneys(
      input,
      rpc,
      config,
      twoPartials ? { ...b, relayerBudgetLamports: "30000" } : b,
    );
  const record = (ref: { signature: string }) => records.get(ref.signature)!;
  return {
    verify,
    input,
    config,
    accounts,
    state,
    actors,
    rpc,
    records,
    record,
  };
}

test("three signed journeys reconcile one starter, prior cash, independent beneficiary and donated units", async () => {
  const { verify, input, state, records } = await fixtures();
  expect(records.size).toBe(11);
  expect(input.patient.setup.bytes).toBe(901);
  expect(input.cli.setup.bytes).toBe(931);
  expect(input.cli.recoveries[0].returned).toBe("10000007");
  await verify();
  state.missingStatus = true;
  await verify();
});

test("an alternate app payout must match its confirmation, real payout account and owner-only recovery", async () => {
  const f = await fixtures({ alternateRecipient: true });
  const payee = f.actors.patient.recipient;
  expect(f.input.patient.setup.bytes).toBe(933);
  expect(payee).not.toBe(f.actors.patient.owner);
  await f.verify();
  for (const changed of [
    undefined,
    f.actors.patient.owner,
    f.actors.cli.recipient,
  ]) {
    f.input.patient.confirmedRecipient = changed;
    await expect(f.verify()).rejects.toThrow("confirmed recipient");
  }
  f.input.patient.confirmedRecipient = payee;
  f.input.completeOnly.confirmedRecipient = payee;
  await expect(f.verify()).rejects.toThrow("confirmed recipient");
  delete f.input.completeOnly.confirmedRecipient;
  const recovery = f.record(f.input.patient.recoveries[0]);
  recovery.meta.postTokenBalances[0].owner = payee;
  await expect(f.verify()).rejects.toThrow();
});

test("reports carry canonical amounts and public transaction references only", async () => {
  const { input } = await fixtures();
  for (const patch of [
    { genesisHash: key("local") },
    { patient: { ...input.patient, cancellation: null } },
    { cli: { ...input.cli, maxAttemptFeeLamports: 10000 } },
    { cli: { ...input.cli, maxAttemptFeeLamports: "010000" } },
    { completeOnly: { ...input.completeOnly, fills: [] } },
    {
      patient: {
        ...input.patient,
        grant: { ...input.patient.grant, privateId: "hidden" },
      },
    },
    {
      patient: {
        ...input.patient,
        setup: { ...input.patient.setup, signatures: 2 },
      },
    },
    {
      patient: {
        ...input.patient,
        setup: { ...input.patient.setup, signedBase64: "private" },
      },
    },
    {
      cli: {
        ...input.cli,
        recoveries: [{ ...input.cli.recoveries[0], returned: "0000001" }],
      },
    },
  ])
    expect(
      JourneyEvidenceSchema.safeParse({ ...input, ...patch }).success,
    ).toBeFalse();
});

type Fixture = Awaited<ReturnType<typeof fixtures>>;
async function cliFixture(options: Parameters<typeof fixtures>[0] = {}) {
  const f = await fixtures({ cliDemo: true, ...options });
  const { patient, completeOnly, ...raw } = f.input;
  const standalone = CliJourneyEvidenceSchema.parse(raw);
  const verifyCli = (record: unknown = standalone) =>
    verifyCliJourney(f.rpc, f.config, b, record);
  return { ...f, standalone, verifyCli, cli: standalone.cli };
}

test("standalone Patient receipt, cancellation and both returns need no app or grant history", async () => {
  const f = await cliFixture();
  await f.verify();
  const { setup, fills, cancellation, recoveries } = f.cli;
  const refs = [setup, ...fills, cancellation, ...recoveries];
  for (const sig of f.records.keys())
    if (!refs.some((row) => row.signature === sig)) f.records.delete(sig);
  expect(f.records.size).toBe(5);
  expect(fills[0].sequenceBefore).toBe("0");
  expect(fills[0].raisedAfter).toBe("49000000");
  expect(recoveries.map((row) => row.returned)).toEqual([
    "50000007",
    "1000000",
  ]);
  await f.verifyCli();
  f.state.missingStatus = true;
  await f.verifyCli();
  await expect(f.verify()).rejects.toThrow();
});

test("CLI readback returns the exact terminal state reconciled with signed history even if the next account read conflicts", async () => {
  const { rpc, config, standalone, actors, accounts, verifyCli } =
    await cliFixture();
  const m = actors.cli;
  const changed = structuredClone(m);
  changed.accounting.raised = String(BigInt(m.accounting.raised) + 1n);
  const alternate = account(
    m.address,
    encodeMandate(changed),
    r.programAddress,
  );
  const readOne = rpc.getAccount.bind(rpc);
  let reads = 0;
  rpc.getAccount = async (key, options) => {
    // The SDK corroborates the receipt against a single mandate read.
    // Substitute the conflicting account only after that check's snapshot.
    const snapshot = await readOne(key, options);
    if (key === m.address) {
      reads++;
      accounts.set(m.address, alternate);
    }
    return snapshot;
  };
  const terminal = await verifyCliJourneyTerminal(rpc, config, b, standalone);
  expect(reads).toBe(1);
  expect(terminal).toEqual(m);
  expect(terminal.accounting.raised).toBe(standalone.cli.fills[0].raisedAfter);
  expect(await rpc.getAccount(m.address, { commitment: "finalized" })).toEqual(
    alternate,
  );
  await expect(verifyCli()).rejects.toThrow(
    "Onchain accounting does not include this execution",
  );
});

test("a fresh beneficiary ATA and a recreated owner destination consume only their actual deposits", async () => {
  const f = await cliFixture();
  const { setup, fills, recoveries } = f.cli;
  function newlyCreated(
    ref: typeof setup | (typeof recoveries)[number],
    owner: string,
    amount: string,
  ) {
    const meta = f.record(ref).meta;
    const row = meta.postTokenBalances.find((token) => token.owner === owner)!;
    meta.preTokenBalances = meta.preTokenBalances.filter(
      (token) => token.accountIndex !== row.accountIndex,
    );
    row.uiTokenAmount.amount = amount;
    const i = Number(row.accountIndex);
    meta.preBalances[i] = "0";
    meta.postBalances[i] = "750000";
    meta.postBalances[0] = String(BigInt(meta.postBalances[0]) - 750000n);
  }
  newlyCreated(setup, f.actors.cli.recipient, "0");
  const fill = f.record(fills[0]).meta;
  fill.preTokenBalances[0].uiTokenAmount.amount = "0";
  fill.postTokenBalances[0].uiTokenAmount.amount = fills[0].raisedAfter;
  newlyCreated(recoveries[0], f.actors.cli.owner, recoveries[0].returned);
  await f.verifyCli();
  const cash = f.record(setup).meta.postTokenBalances.at(-1)!;
  cash.uiTokenAmount.amount = "1";
  await expect(f.verifyCli()).rejects.toThrow("cash changed at setup");
});

test("standalone schema rejects a grant, second fill, missing owner cancellation or opaque extra fields", async () => {
  const { input, standalone, cli, verifyCli } = await cliFixture();
  for (const patch of [
    { grant: input.patient.grant },
    { confirmedRecipient: recipient.publicKey.toBase58() },
    { setup: { ...cli.setup, signatures: 2 } },
    { fills: [...cli.fills, ...cli.fills] },
    { maxAttemptFeeLamports: "10001" },
    { cancellation: null },
    { recoveries: [] },
  ]) {
    await expect(
      verifyCli({ ...standalone, cli: { ...cli, ...patch } }),
    ).rejects.toThrow();
  }
  await expect(verifyCli(input)).rejects.toThrow();
  await expect(
    verifyCli({ ...standalone, programAddress: key("other") }),
  ).rejects.toThrow("wrong launch");
  const completed = await fixtures();
  await expect(
    verifyCli({ ...standalone, cli: completed.input.cli }),
  ).rejects.toThrow();
});

test("a signed substitute recipient, stale sequence or slot and alternate compute message cannot pass", async () => {
  for (const cliBeneficiary of [
    signer("cli owner").publicKey.toBase58(),
    signer("cli planner").publicKey.toBase58(),
    signer("cli relayer").publicKey.toBase58(),
    b.planner,
    b.grantTreasury,
  ]) {
    const f = await cliFixture({ cliBeneficiary });
    await expect(f.verifyCli()).rejects.toThrow();
  }
  for (const options of [
    { cliSequence: "1" },
    { cliExpiry: "1" },
    { cliComputeLimit: 400001 },
  ]) {
    const f = await cliFixture(options);
    await expect(f.verifyCli()).rejects.toThrow();
  }
});

test("the standalone verifier binds the original nonce, mandate, one-owner setup and signed relayer", async () => {
  const f = await cliFixture();
  const { cli, standalone, verifyCli } = f;
  for (const patch of [
    { setup: { ...cli.setup, bytes: cli.setup.bytes + 1 } },
    { relayer: signer("substitute relayer").publicKey.toBase58() },
    { relayer: b.relayer },
    { maxAttemptFeeLamports: "9999" },
    { mandate: f.input.patient.mandate },
    { cancellation: f.input.patient.cancellation },
  ])
    await expect(
      verifyCli({ ...standalone, cli: { ...cli, ...patch } }),
    ).rejects.toThrow();
  const m = f.actors.cli;
  f.accounts.set(
    m.address,
    account(
      m.address,
      encodeMandate({ ...m, nonceHex: "09".repeat(16) }),
      r.programAddress,
    ),
  );
  await expect(verifyCli()).rejects.toThrow("Mandate PDA mismatch");
});

test("no repeated identities, unfinished fills, stale snapshots or open vaults in standalone history", async () => {
  const f = await cliFixture();
  const { cli, standalone, verifyCli } = f;
  for (const patch of [
    {
      cancellation: {
        signature: cli.setup.signature,
        slot: cli.cancellation.slot,
      },
    },
    { recoveries: cli.recoveries.slice(0, 1) },
    { recoveries: cli.recoveries.map((rec) => ({ ...rec, sourceIndex: 0 })) },
    { recoveries: cli.recoveries.toReversed() },
    { fills: [{ ...cli.fills[0], raisedAfter: "49000001" }] },
  ])
    await expect(
      verifyCli({ ...standalone, cli: { ...cli, ...patch } }),
    ).rejects.toThrow();
  f.state.pending = cli.fills[0].signature;
  await expect(verifyCli()).rejects.toThrow("pending");
  f.state.pending = "";
  const addr = deriveAta(cli.mandate, r.sources[2].mint);
  f.accounts.set(addr, account(addr, new Uint8Array(165)));
  await expect(verifyCli()).rejects.toThrow("open source vault");
  f.accounts.delete(addr);
  const getMultiple = f.rpc.getMultipleAccounts;
  f.rpc.getMultipleAccounts = async (addresses, options) => {
    const result = await getMultiple(addresses, options);
    if (addresses[0] !== cli.mandate) return result;
    expect(options?.minContextSlot).toBe(cli.recoveries.at(-1)!.slot);
    return {
      contextSlot: cli.setup.slot,
      accounts: result.accounts.map(
        (a) => a && { ...a, contextSlot: cli.setup.slot },
      ),
    };
  };
  await expect(verifyCli()).rejects.toThrow("stale history");
});

test("all owner effects are bound even if an unrelated lamport transfer conserves the total", async () => {
  const f = await cliFixture();
  for (const ref of [f.cli.setup, f.cli.cancellation, ...f.cli.recoveries]) {
    const meta = f.record(ref).meta;
    const before = [...meta.postBalances];
    const n = before.length;
    meta.postBalances[n - 2] = String(BigInt(before[n - 2]) + 1n);
    meta.postBalances[n - 1] = String(BigInt(before[n - 1]) - 1n);
    await expect(f.verifyCli()).rejects.toThrow("custody effects");
    meta.postBalances = before;
  }
  const { meta } = f.record(f.cli.cancellation);
  meta.postTokenBalances.push({
    ...f.record(f.cli.setup).meta.postTokenBalances[0],
    accountIndex: "0",
  });
  await expect(f.verifyCli()).rejects.toThrow("custody effects");
});

test("fees, new ATA deposits and refunded rent cannot conceal transfers to other accounts", async () => {
  const f = await cliFixture();
  const setup = f.record(f.cli.setup).meta;
  const recipientIndex = Number(setup.postTokenBalances.at(-1)!.accountIndex);
  setup.fee = "5001";
  setup.postBalances[recipientIndex] = "99999999";
  await expect(f.verifyCli()).rejects.toThrow("custody effects");
  setup.fee = "5000";
  setup.postBalances[recipientIndex] = "100000000";
  const vaults = setup.postTokenBalances.filter(
    (row) => row.owner === f.cli.mandate,
  );
  const [a, b] = vaults.map((row) => Number(row.accountIndex));
  setup.postBalances[a] = "750001";
  setup.postBalances[b] = "749999";
  await expect(f.verifyCli()).rejects.toThrow(
    "inconsistent new token account deposits",
  );
  setup.postBalances[a] = setup.postBalances[b] = "750000";
  const ret = f.record(f.cli.recoveries[0]).meta;
  const destination = Number(ret.postTokenBalances[0].accountIndex);
  ret.postBalances[destination] = "100000001";
  ret.postBalances[0] = "5744999";
  await expect(f.verifyCli()).rejects.toThrow("custody effects");
});

test("token balances need a funded account on each reported side, including protected and recovered holdings", async () => {
  const f = await cliFixture();
  const setup = f.record(f.input.patient.setup).meta;
  const protectedRow = setup.postTokenBalances.find(
    (row) => row.mint === r.sources[1].mint,
  )!;
  const i = Number(protectedRow.accountIndex);
  setup.preBalances[i] = setup.postBalances[i] = "0";
  await expect(f.verify()).rejects.toThrow("corresponding native balance");
  const ret = f.record(f.cli.recoveries[0]).meta;
  const j = Number(ret.postTokenBalances[0].accountIndex);
  ret.preBalances[j] = ret.postBalances[j] = "0";
  await expect(f.verifyCli()).rejects.toThrow("corresponding native balance");
  ret.preTokenBalances = ret.preTokenBalances.filter(
    (row) => row.accountIndex !== String(j),
  );
  ret.postTokenBalances[0].uiTokenAmount.amount = f.cli.recoveries[0].returned;
  await expect(f.verifyCli()).rejects.toThrow("corresponding native balance");
});

test("pre-existing funded or protected vault inventory also needs an owner recovery", async () => {
  const f = await cliFixture();
  const { meta, transaction } = f.record(f.cli.setup);
  const { message } = decodeTransaction(Buffer.from(transaction[0], "base64"));
  const vault = meta.postTokenBalances.find(
    (row) => row.owner === f.cli.mandate,
  )!;
  const before = structuredClone(vault);
  before.uiTokenAmount.amount = "7";
  vault.uiTokenAmount.amount = "100000007";
  meta.preTokenBalances.push(before);
  const vaultIndex = Number(before.accountIndex);
  meta.preBalances[vaultIndex] = meta.postBalances[vaultIndex];
  meta.postBalances[0] = String(BigInt(meta.postBalances[0]) + 750000n);
  const fill = f.record(f.cli.fills[0]).meta;
  const pre = fill.preTokenBalances.find((row) => row.owner === f.cli.mandate)!;
  const post = fill.postTokenBalances.find(
    (row) => row.owner === f.cli.mandate,
  )!;
  await expect(f.verifyCli()).rejects.toThrow("loss of vault inventory");
  pre.uiTokenAmount.amount = "100000008";
  post.uiTokenAmount.amount = "50000008";
  await expect(f.verifyCli()).rejects.toThrow(
    "return of observed vault inventory",
  );
  pre.uiTokenAmount.amount = "100000007";
  post.uiTokenAmount.amount = "50000007";
  await f.verifyCli();
  before.uiTokenAmount.amount = "8";
  vault.uiTokenAmount.amount = "100000008";
  await expect(f.verifyCli()).rejects.toThrow("pre-existing inventory");
  before.uiTokenAmount.amount = "7";
  vault.uiTokenAmount.amount = "100000007";
  const mint = r.sources[2].mint;
  const protectedVault = deriveAta(f.cli.mandate, mint);
  const accountIndex = String(
    message.staticAccountKeys.findIndex((k) => k.toBase58() === protectedVault),
  );
  const donated = { ...before, accountIndex, mint };
  meta.preTokenBalances.push(donated);
  meta.postTokenBalances.push(donated);
  await expect(f.verifyCli()).rejects.toThrow("pre-existing inventory");
});

async function failures(mutations: ((f: Fixture) => void)[]) {
  for (const mutate of mutations) {
    const f = await fixtures();
    mutate(f);
    await expect(f.verify()).rejects.toThrow();
  }
}
test("local ledgers, role substitution, rejected or pending signatures and missing final records cannot pass", async () => {
  await failures([
    (f) => {
      f.state.genesis = key("local");
      f.rpc.assertDevnet = async () => {};
    },
    (f) => (f.input.programAddress = key("other")),
    (f) => (f.input.registryHash = "0".repeat(64)),
    (f) => (f.input.cli.relayer = b.relayer),
    (f) => (f.input.cli.relayer = f.actors.cli.planner),
    (f) => (f.input.cli.maxAttemptFeeLamports = "9999"),
    (f) => (f.input.patient.grant = f.input.patient.setup),
    (f) =>
      (f.input.completeOnly.grant = {
        signature: f.input.patient.setup.signature,
        slot: f.input.patient.setup.slot,
      }),
    (f) => (f.state.pending = f.input.patient.cancellation.signature),
    (f) => f.records.delete(f.input.completeOnly.setup.signature),
    (f) =>
      (f.record(f.input.patient.grant).meta.err = {
        InstructionError: ["2", { Custom: "1" }],
      }),
    (f) =>
      (f.record(f.input.patient.grant).meta.status = {
        Err: "TransactionError",
      }),
    (f) => (f.record(f.input.patient.cancellation).slot = "5"),
    (f) =>
      (f.input.cli.recoveries[0].signature =
        f.input.patient.recoveries[0].signature),
    (f) => f.accounts.delete(f.input.completeOnly.mandate),
  ]);
});

test("altered setup or grants, misattributed receipts and mismatched terminal state are rejected", async () => {
  await failures([
    (f) => f.input.patient.setup.bytes++,
    (f) => {
      const raw = f.record(f.input.patient.setup);
      const bytes = Buffer.from(raw.transaction[0], "base64");
      bytes[2] ^= 1;
      raw.transaction[0] = bytes.toString("base64");
    },
    (f) =>
      (f.record(
        f.input.patient.grant,
      ).meta.postTokenBalances[0].uiTokenAmount.amount = "500000001"),
    (f) =>
      (f
        .record(f.input.patient.grant)
        .meta.postTokenBalances.at(-1)!.uiTokenAmount.amount = "1"),
    (f) =>
      (f.record(
        f.input.patient.setup,
      ).meta.postTokenBalances[1].uiTokenAmount.amount = "99999999"),
    (f) =>
      (f
        .record(f.input.patient.setup)
        .meta.postTokenBalances.at(-1)!.uiTokenAmount.amount =
        "9007199254740994"),
    (f) =>
      (f.record(
        f.input.patient.fills[0],
      ).meta.postTokenBalances[0].uiTokenAmount.amount = "9007199303740994"),
    (f) => f.record(f.input.patient.fills[0]).meta.logMessages.splice(1, 1),
    (f) => {
      f.input.patient.fills[0].legs[0].credit = "49000001";
      f.input.patient.fills[0].raisedAfter = "49000001";
    },
    (f) => {
      const m = f.actors.patient;
      m.accounting.spent[0] = "50000001";
      f.accounts.set(
        m.address,
        account(m.address, encodeMandate(m), r.programAddress),
      );
    },
    (f) => (f.record(f.input.completeOnly.fills[0]).meta.fee = "10001"),
    (f) =>
      (f.record(f.input.cli.fills[0]).meta.postTokenBalances[0].owner =
        f.actors.cli.owner),
  ]);
});
test("owner-only recovery requires each vault, exact excess balance, destination, closure and rent", async () => {
  await failures([
    (f) => (f.input.cli.recoveries[0].returned = "10000000"),
    (f) => (f.input.patient.recoveries[0].sourceIndex = 1),
    (f) =>
      (f.record(
        f.input.cli.recoveries[0],
      ).meta.postTokenBalances[0].uiTokenAmount.amount = "410000000"),
    (f) =>
      (f.record(f.input.cli.recoveries[0]).meta.postTokenBalances[0].owner =
        f.actors.cli.recipient),
    (f) =>
      (f.record(f.input.patient.recoveries[0]).meta.postBalances[0] =
        "5744999"),
    (f) => {
      const addr = deriveAta(f.actors.completeOnly.address, r.sources[0].mint);
      f.accounts.set(addr, account(addr, new Uint8Array(165)));
    },
  ]);
});

test("all Patient fills replay in order before independent CLI cancellation and recovery", async () => {
  const f = await fixtures({ twoPartials: true, independentRecovery: true });
  expect(f.input.patient.fills[1].raisedAfter).toBe("48000000");
  await f.verify();
  await expect(verifyJourneys(f.input, f.rpc, f.config, b)).rejects.toThrow(
    "relayer budget",
  );
  f.input.patient.fills.reverse();
  await expect(f.verify()).rejects.toThrow("out of order");
  f.input.patient.fills.pop();
  await expect(f.verify()).rejects.toThrow("sequence history");
});

test("a positive protected holding must be shown by an app setup even when the CLI protects a holding", async () => {
  const all = await fixtures({ allAppCaps: true });
  expect(all.actors.patient.terms.caps.every((cap) => cap !== "0")).toBeTrue();
  expect(
    all.actors.completeOnly.terms.caps.every((cap) => cap !== "0"),
  ).toBeTrue();
  await expect(all.verify()).rejects.toThrow("no positive protected holding");
  const f = await fixtures();
  const patient = f.record(f.input.patient.setup).meta,
    complete = f.record(f.input.completeOnly.setup).meta;
  const drop = (m: typeof patient) => {
    m.preTokenBalances = m.preTokenBalances.filter(
      (row) => row.mint !== r.sources[1].mint,
    );
    m.postTokenBalances = m.postTokenBalances.filter(
      (row) => row.mint !== r.sources[1].mint,
    );
  };
  drop(patient);
  // Complete can provide this evidence by itself. Zero and absent rows from
  // both app setups cannot be replaced with the earlier grant or CLI proof.
  await f.verify();
  const both = [
    ...complete.preTokenBalances,
    ...complete.postTokenBalances,
  ].filter((row) => row.mint === r.sources[1].mint);
  expect(both).toHaveLength(2);
  for (const row of both) row.uiTokenAmount.amount = "0";
  await expect(f.verify()).rejects.toThrow("no positive protected holding");
  drop(complete);
  await expect(f.verify()).rejects.toThrow("no positive protected holding");
});

test("one protected minor unit is enough, but a debit or a sale disqualifies the setup", async () => {
  const f = await fixtures();
  for (const flow of [f.input.patient, f.input.completeOnly]) {
    const meta = f.record(flow.setup).meta;
    for (const row of [...meta.preTokenBalances, ...meta.postTokenBalances]) {
      if (row.mint === r.sources[1].mint)
        row.uiTokenAmount.amount = flow === f.input.patient ? "1" : "0";
    }
  }
  await f.verify();
  const balance = f
    .record(f.input.patient.setup)
    .meta.postTokenBalances.find((row) => row.mint === r.sources[1].mint)!;
  balance.uiTokenAmount.amount = "0";
  await expect(f.verify()).rejects.toThrow("unexpected setup deposits");
  balance.uiTokenAmount.amount = "1";
  f.input.patient.fills[0].legs[0].sourceIndex = 1;
  await expect(f.verify()).rejects.toThrow("protected source appears");
});
