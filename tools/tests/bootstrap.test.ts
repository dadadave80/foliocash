import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_SLOT_HASHES_PUBKEY,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { getCreateMetadataAccountV3InstructionDataSerializer } from "@metaplex-foundation/mpl-token-metadata";
import { DEVNET_PROGRAM_ID } from "@raydium-io/raydium-sdk-v2";
import {
  DEVNET_GENESIS_HASH,
  CPMM_PROGRAM,
  U64_MAX,
  LaunchBudgetSchema,
  registryRoles,
} from "@foliocash/contracts";
import {
  verifySignedTransaction,
  DevnetRpc,
  buildTransaction,
} from "@foliocash/sdk";
import {
  allocations,
  identities,
  budgetFor,
  checkOperatorPins,
  InputSchema,
  launchInputSha256,
  reviewedLaunchInput,
  type LaunchInput,
} from "../bootstrap/input";
import { launch, preview, parseArgs } from "../bootstrap";
import { RESERVES, programRent } from "../bootstrap/funding";
import { createMint, allocateSupply, revokeMint } from "../bootstrap/mints";
import {
  checkBuild,
  checkSupply,
  recentLookupSlot,
} from "../bootstrap/registry";
import { poolInstruction } from "../bootstrap/pools";
import { BootstrapJournal, Operator } from "../bootstrap/journal";
import snapshot from "../../artifacts/public-devnet-probe.json";

const offline = () => Keypair.generate().publicKey.toBase58();
const bytes = Uint8Array.from([127, 69, 76, 70, ...new Uint8Array(60)]);
const input: LaunchInput = {
  genesisHash: DEVNET_GENESIS_HASH,
  programAddress: offline(),
  programSha256: createHash("sha256").update(bytes).digest("hex"),
  upgradeAuthority: offline(),
  bootstrapAuthority: offline(),
  mintAuthority: offline(),
  liquidityAuthority: offline(),
  grantTreasury: offline(),
  relayer: offline(),
  planner: offline(),
  testReserveOwner: offline(),
  claimLimit: "50",
  testReservePerSource: "5000000000",
  relayerBudgetLamports: "5000000",
  maxAttemptFeeLamports: "10000",
  ammConfigIndex: 0,
};
const tmp: string[] = [];
function path() {
  const dir = mkdtempSync(join(tmpdir(), "folio-bootstrap-test-"));
  tmp.push(dir);
  return join(dir, "journal.sqlite");
}
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { force: true, recursive: true });
});

test("bootstrap is explicit, finite, named and read-only by default", async () => {
  const hash = launchInputSha256(input);
  const approval = ["--apply", "--input-sha256", hash, "--max-lamports"];
  for (const args of [
    [],
    ["--apply"],
    ["--apply", "--max-lamports", "2500000000"],
    ["--dry-run", "--apply"],
    [...approval, "0"],
    [...approval, "1e9"],
    [...approval, "18446744073709551616"],
    [...approval, "1", "--"],
    [...approval, "1", "--input-sha256", hash],
    ["--apply", "--input-sha256", "A".repeat(64), "--max-lamports", "1"],
    ["--apply", "--input-sha256", hash.slice(1), "--max-lamports", "1"],
  ])
    expect(() => parseArgs(args)).toThrow();
  expect(parseArgs(["--", "--dry-run"])).toEqual({ apply: false });
  expect(parseArgs(["--", ...approval, "2500000000"])).toEqual({
    apply: true,
    inputSha256: hash,
    max: 2500000000n,
  });
  const a = await preview(input);
  expect(a.launchInputSha256).toBe(hash);
  expect((await preview()).launchInputSha256).toBeNull();
  expect(a.signed || a.submitted || a.readyForDeployment).toBe(false);
  expect(a.estimates.spendableGrantLimit).toBe("648771900");
  expect(a.estimates.grantTreasury).toBe(
    String(648771900n + BigInt(snapshot.costs.walletRent)),
  );
  expect(a.estimates.relayer).toBe(
    String(5000000n + BigInt(snapshot.costs.walletRent)),
  );
  expect(a.estimates.relayerAttempts).toEqual({
    feeAtObservedRate: "10000",
    feeCap: "10000",
    spendingCap: "5000000",
    signingLimit: "500",
    capacityAtObservedRate: "500",
  });
  expect(
    (await preview({ ...input, relayerBudgetLamports: "19999" })).estimates
      .relayerAttempts?.capacityAtObservedRate,
  ).toBe("1");
  expect(
    (await preview({ ...input, maxAttemptFeeLamports: "9999" })).estimates
      .relayerAttempts?.capacityAtObservedRate,
  ).toBe("0");
  expect((await preview()).estimates.relayerAttempts).toBeNull();
  expect(a.registry?.settlementDecimals).toBe(6);
  expect(a.registry?.sources.map((s) => s.ammConfig)).toEqual(
    Array(3).fill(snapshot.feeConfig.address),
  );
  const wrong = new DevnetRpc("https://example.invalid", {
    fetch: async (_, opts) => {
      const { id, method } = JSON.parse(String(opts.body));
      expect(method).toBe("getGenesisHash");
      return Response.json({ id, jsonrpc: "2.0", result: "not-devnet" });
    },
  });
  await expect(preview(undefined, wrong)).rejects.toThrow();
});

test("bootstrap guard binds the canonical funding input before operator or RPC access", async () => {
  const fundingDigest = createHash("sha256")
    .update(JSON.stringify(InputSchema.parse(input)))
    .digest("hex");
  const reordered = Object.fromEntries(
    Object.entries(input).reverse(),
  ) as LaunchInput;
  expect((await preview(reordered)).launchInputSha256).toBe(fundingDigest);
  expect(reviewedLaunchInput(reordered, fundingDigest)).toEqual(input);
  for (const change of [
    { grantTreasury: offline() },
    { relayer: offline() },
    { planner: offline() },
    { mintAuthority: offline() },
    { liquidityAuthority: offline() },
    { programSha256: "a".repeat(64) },
    { claimLimit: "49" },
    { testReservePerSource: "5000000001" },
    { ammConfigIndex: 1 },
    { relayerBudgetLamports: "4999999" },
    { maxAttemptFeeLamports: "9999" },
  ]) {
    const changed = InputSchema.parse({ ...input, ...change });
    await expect(
      launch(changed, 2500000000n, {} as DevnetRpc, fundingDigest),
    ).rejects.toThrow("reviewed funding intent");
  }
});

test("operator identity, allocation overflow and budget inconsistencies fail closed", async () => {
  expect(InputSchema.parse(input)).toEqual(input);
  for (const override of [
    { planner: input.relayer },
    { testReserveOwner: input.grantTreasury },
    { claimLimit: "51" },
    { claimLimit: "0" },
    { genesisHash: "mainnet" },
    { testReservePerSource: 4 },
  ]) {
    expect(InputSchema.safeParse({ ...input, ...override }).success).toBe(
      false,
    );
  }
  expect(() =>
    allocations({ ...input, testReservePerSource: String(U64_MAX) }),
  ).toThrow();
  const a = allocations(input);
  expect(a.sources.map((x) => x.supply)).toEqual([
    "5030000000000",
    "1030000000000",
    "35000000000",
  ]);
  expect(a.settlement).toEqual({ supply: "6005000000000" });
  const { registry } = await identities(input),
    budget = budgetFor(input, registry, snapshot.costs);
  expect(budget.sourceBudgets).toEqual([
    "25000000000",
    "25000000000",
    "25000000000",
  ]);
  expect(() =>
    budgetFor(
      { ...input, maxAttemptFeeLamports: "9999" },
      registry,
      snapshot.costs,
    ),
  ).toThrow();
  expect(
    LaunchBudgetSchema.safeParse({
      ...budget,
      grantBudgetLamports: "648771899",
    }).success,
  ).toBe(false);
  expect(
    LaunchBudgetSchema.safeParse({
      ...budget,
      sourceBudgets: ["24999999999", ...budget.sourceBudgets.slice(1)],
    }).success,
  ).toBe(false);
});
test("launch demands the exact non-fixture binary and the compiled bootstrap authority", () => {
  const sidecar = {
    sha256: input.programSha256,
    bootstrapAuthority: input.bootstrapAuthority,
    fixture: false,
  };
  checkBuild(input, bytes, sidecar);
  expect(() =>
    checkBuild(input, bytes, { ...sidecar, fixture: true }),
  ).toThrow();
  expect(() =>
    checkBuild(input, bytes, { ...sidecar, bootstrapAuthority: offline() }),
  ).toThrow();
  const changed = bytes.slice();
  changed[61] = 1;
  expect(() => checkBuild(input, changed, sidecar)).toThrow();
});
test("legacy mint, immutable metadata, checked allocations and sorted CPMM address roles match the SDK", async () => {
  const creator = Keypair.generate(),
    payer = Keypair.generate(),
    issuer = Keypair.generate();
  const x = {
    ...input,
    mintAuthority: issuer.publicKey.toBase58(),
    liquidityAuthority: creator.publicKey.toBase58(),
    bootstrapAuthority: payer.publicKey.toBase58(),
  };
  const { assets, markets, registry } = await identities(x);
  expect(registry).toEqual((await identities(x)).registry);
  expect(
    (await identities({ ...x, programAddress: offline() })).registry
      .registryHash,
  ).not.toBe(registry.registryHash);
  expect(registryRoles(registry)).toHaveLength(22);
  const sign = async (
    instructions: Parameters<typeof buildTransaction>[0]["instructions"],
    key: Keypair,
  ) => {
    const tx = buildTransaction({
      feePayer: x.bootstrapAuthority,
      blockhash: offline(),
      instructions,
      computeUnitLimit: 1400000,
      priorityFeeMicroLamports: 0n,
    });
    tx.sign([payer, key]);
    const b = tx.serialize();
    expect(b.length).toBeLessThanOrEqual(1232);
    expect((await verifySignedTransaction(b)).length).toBeGreaterThan(80);
  };
  for (const asset of assets) {
    const ix = createMint(
      payer.publicKey,
      issuer.publicKey,
      asset,
      "9007199254740993",
    );
    const baseline = SystemProgram.createAccountWithSeed({
      fromPubkey: payer.publicKey,
      newAccountPubkey: asset.mint,
      basePubkey: issuer.publicKey,
      seed: asset.seed,
      lamports: 0,
      space: 82,
      programId: TOKEN_PROGRAM_ID,
    });
    baseline.data.writeBigUInt64LE(9007199254740993n, 44 + asset.seed.length);
    expect(ix[0].data).toEqual(baseline.data);
    expect(ix[0].keys).toEqual(baseline.keys);
    expect(ix[1].data[1]).toBe(6);
    expect(ix[1].data[34]).toBe(0);
    const [metadata] =
      getCreateMetadataAccountV3InstructionDataSerializer().deserialize(
        ix[2].data,
      );
    expect(metadata.isMutable).toBe(false);
    expect(metadata.data.name).toBe(asset.name);
    expect(metadata.data.uri).toBe("");
    await sign(ix, issuer);
    const owners = [
      creator.publicKey,
      new PublicKey(x.grantTreasury),
      new PublicKey(x.testReserveOwner),
    ];
    const split = allocateSupply(
      payer.publicKey,
      issuer.publicKey,
      asset.mint,
      owners.map((owner) => ({ owner, amount: "9007199254740993" })),
    );
    expect(split[1].data.readBigUInt64LE(1)).toBe(9007199254740993n);
    expect(split[1].keys[1].pubkey).toEqual(
      getAssociatedTokenAddressSync(asset.mint, creator.publicKey),
    );
    await sign(split, issuer);
    expect(revokeMint(asset.mint, issuer.publicKey).data[2]).toBe(0);
  }
  for (const [i, market] of markets.entries()) {
    expect(
      Buffer.compare(market.mintA.toBuffer(), market.mintB.toBuffer()),
    ).toBeLessThan(0);
    const ix = poolInstruction(market, creator.publicKey, RESERVES[i]);
    expect(ix.programId.toBase58()).toBe(CPMM_PROGRAM);
    expect(
      ix.keys.some((k) =>
        k.pubkey.equals(DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_FEE_ACC),
      ),
    ).toBe(true);
    expect(ix.keys[0].isWritable && ix.keys[0].isSigner).toBe(true);
    expect(ix.data.readBigUInt64LE(8)).toBe(BigInt(RESERVES[i]));
    expect(ix.data.readBigUInt64LE(16)).toBe(BigInt(RESERVES[i]));
    await sign([ix], creator);
  }
});

function harness(file: string, max = 6000n) {
  const payer = Keypair.generate(),
    blockhash = offline();
  const identity = { program: input.programAddress };
  let store = new BootstrapJournal(file, identity, max),
    sends = 0;
  let crash = true,
    sig: string | undefined,
    signed: Uint8Array | undefined;
  const state = {
    status: null as null | {
      confirmationStatus: string;
      slot: string;
      err: unknown;
    },
    height: "22",
    debit: 5001n,
    historyOnly: false,
  };
  const rpc = {
    assertDevnet: async () => {},
    getLatestBlockhash: async () => ({
      blockhash,
      lastValidBlockHeight: "40",
      contextSlot: "15",
    }),
    getMultipleAccounts: async () => ({
      accounts: [{ lamports: "10000" }],
      contextSlot: "16",
    }),
    simulate: async () => ({ err: null, accounts: [{ lamports: "4999" }] }),
    getSignatureStatus: async () => {
      if (crash && sends) throw Error("connection lost");
      return state.status;
    },
    send: async (bytes: Uint8Array) => {
      const signature = await verifySignedTransaction(bytes);
      expect(store.get("step")?.bytes).toEqual(bytes);
      expect(store.get("step")?.state).toBe("submitted");
      if (signed) {
        expect(signed).toEqual(bytes);
        expect(sig).toBe(signature);
      }
      signed = bytes;
      sig = signature;
      sends++;
      if (crash) throw Error("timeout");
      state.status = { confirmationStatus: "finalized", slot: "17", err: null };
      return signature;
    },
    request: async (method: string) =>
      method === "getBlockHeight"
        ? state.height
        : !state.historyOnly && !state.status
          ? null
          : {
              slot: "17",
              transaction: [Buffer.from(signed!).toString("base64"), "base64"],
              meta: {
                err: state.status?.err ?? null,
                preBalances: ["10000"],
                postBalances: [String(10000n - state.debit)],
              },
            },
  } as unknown as DevnetRpc;
  const ix = SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: Keypair.generate().publicKey,
    lamports: 1n,
  });
  return {
    state,
    get sends() {
      return sends;
    },
    get store() {
      return store;
    },
    run: () =>
      new Operator(rpc, store, payer).perform("step", { instructions: [ix] }),
    restart: () => {
      store.close();
      crash = false;
      store = new BootstrapJournal(file, identity, max);
    },
  };
}
test("a timeout survives restart with the same identity and no repeat once finalized", async () => {
  const file = path(),
    h = harness(file);
  await expect(h.run()).rejects.toThrow("connection lost");
  const row = h.store.get("step")!;
  expect(row.cost).toBe("5001");
  expect(h.sends).toBe(1);
  expect(() => h.store.record({ ...row, name: "other" })).toThrow("pending");
  h.restart();
  expect((await h.run()).signature).toBe(row.signature);
  expect(h.sends).toBe(2);
  expect((await h.run()).slot).toBe("17");
  expect(h.sends).toBe(2);
  h.store.close();
  expect(
    () => new BootstrapJournal(file, { program: offline() }, 6000n),
  ).toThrow("identity");
  expect(
    () => new BootstrapJournal(file, { program: input.programAddress }, 6500n),
  ).toThrow("limit");
});
test("max debit, invalidity, observed overrun and failed finality block continuation", async () => {
  const short = harness(path(), 5000n);
  await expect(short.run()).rejects.toThrow("limit");
  expect(short.sends).toBe(0);
  short.store.close();
  const h = harness(path());
  await expect(h.run()).rejects.toThrow();
  h.restart();
  h.state.height = "41";
  await expect(h.run()).rejects.toThrow("Expired");
  expect(h.sends).toBe(1);
  h.state.status = { slot: "17", confirmationStatus: "finalized", err: null };
  h.state.debit = 5002n;
  await expect(h.run()).rejects.toThrow("reservation");
  h.state.debit = 5000n;
  h.state.status.err = { failed: true };
  await expect(h.run()).rejects.toThrow("Finalized bootstrap failure");
  expect(h.store.get("step")?.state).toBe("failed");
  h.store.close();
});
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
} from "@solana/web3.js";
import {
  bindRuntime,
  manifestHash,
  verifyLaunchSignature,
} from "@foliocash/service-auth";
import {
  attest,
  prefund,
  expectedSteps,
  verifyTerms,
  verifySteps,
} from "../bootstrap/audit";
import { lookupSlot } from "../bootstrap/registry";
import { auditBootstrapHistory } from "../bootstrap/history";

test("a signed launch binds the complete budget, frozen mapping and all original authority roles", async () => {
  const payer = Keypair.generate(),
    x = { ...input, bootstrapAuthority: payer.publicKey.toBase58() };
  const { registry } = await identities(x);
  const config = {
      registry,
      planner: x.planner,
      genesisHash: DEVNET_GENESIS_HASH,
    } as const,
    b = budgetFor(x, registry, snapshot.costs);
  const mapping = { id: "isolated" };
  const manifest = attest(
    {
      registryHash: registry.registryHash,
      registry: registry.address,
      configHash: manifestHash(config),
      benchmarkHash: manifestHash(mapping),
      budgetHash: manifestHash(b),
      allocation: allocations(x),
    },
    payer,
  );
  expect(bindRuntime(manifest, config, b, mapping, x).registryHash).toBe(
    registry.registryHash,
  );
  verifyTerms(x, config, snapshot.costs, b);
  for (const field of [
    "grantTreasury",
    "relayer",
    "planner",
    "bootstrapAuthority",
    "upgradeAuthority",
    "liquidityAuthority",
    "mintAuthority",
    "claimLimit",
    "maxAttemptFeeLamports",
    "relayerBudgetLamports",
  ]) {
    const changed = {
      ...b,
      [field]:
        field === "claimLimit"
          ? "49"
          : field.endsWith("Lamports")
            ? field === "maxAttemptFeeLamports"
              ? "9999"
              : "15000"
            : offline(),
    };
    expect(() => verifyTerms(x, config, snapshot.costs, changed)).toThrow();
    expect(() => bindRuntime(manifest, config, changed, mapping, x)).toThrow();
  }
  expect(() =>
    bindRuntime(manifest, config, b, { id: "replaced" }, x),
  ).toThrow();
  // A valid signature under a key supplied only by a replacement bundle is insufficient.
  const replacement = Keypair.generate();
  const budget = { ...b, bootstrapAuthority: replacement.publicKey.toBase58() };
  const { attestation: _, ...original } = manifest;
  const forged = attest(
    { ...original, budgetHash: manifestHash(budget) },
    replacement,
  );
  expect(() =>
    verifyLaunchSignature(forged, budget.bootstrapAuthority),
  ).not.toThrow();
  expect(() => bindRuntime(forged, config, budget, mapping, x)).toThrow(
    /externally configured/,
  );
  expect(() =>
    bindRuntime(manifest, config, b, mapping, {
      ...x,
      programAddress: offline(),
    }),
  ).toThrow(/externally configured/);
  expect(() =>
    verifyLaunchSignature(
      { ...manifest, allocation: {} },
      x.bootstrapAuthority,
    ),
  ).toThrow();
  expect(() => verifyLaunchSignature(manifest, offline())).toThrow();
});
test("all 21 bootstrap messages can be independently reconstructed, signed and bound to ordered finalized history", async () => {
  const payer = Keypair.generate(),
    issuer = Keypair.generate(),
    creator = Keypair.generate();
  const x = InputSchema.parse({
    ...input,
    bootstrapAuthority: payer.publicKey.toBase58(),
    liquidityAuthority: creator.publicKey.toBase58(),
    mintAuthority: issuer.publicKey.toBase58(),
  });
  const { registry, assets, markets } = await identities(x);
  const [, key] = AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey,
    payer: payer.publicKey,
    recentSlot: 512n,
  });
  const table = new AddressLookupTableAccount({
    key,
    state: {
      deactivationSlot: U64_MAX,
      lastExtendedSlot: 519,
      lastExtendedSlotStartIndex: 16,
      addresses: [registry.address, ...registryRoles(registry)].map(
        (k) => new PublicKey(k),
      ),
    },
  });
  const config = {
    genesisHash: DEVNET_GENESIS_HASH,
    planner: x.planner,
    registry: {
      ...registry,
      clientMetadata: { lookupTableAddress: key.toBase58() },
    },
  } as const;
  const budget = budgetFor(x, registry, snapshot.costs);
  const steps = await expectedSteps(
    x,
    config,
    snapshot.costs,
    budget,
    "512",
    table,
  );
  expect(steps.size).toBe(21);
  const history = new Map<
    string,
    {
      slot: string;
      transaction: string[];
      meta: {
        err: unknown;
        fee: string;
        preBalances: string[];
        postBalances: string[];
      };
    }
  >();
  const rows: {
    name: string;
    signature: string;
    slot: string;
    state: string;
    last_height: string;
    cost: string;
  }[] = [];
  const balances = new Map([
    [x.bootstrapAuthority, 720000000n],
    [x.liquidityAuthority, 500000000n],
  ]);
  const c = snapshot.costs;
  const perByte = BigInt(c.walletRent) / 128n;
  for (const [name, step] of steps) {
    const tx = buildTransaction({
      ...step,
      feePayer: x.bootstrapAuthority,
      blockhash: offline(),
      priorityFeeMicroLamports: 0n,
      computeUnitLimit: 1400000,
    });
    tx.sign([
      payer,
      ...(name.startsWith("pool-")
        ? [creator]
        : /^(mint|supply|revoke)-/.test(name)
          ? [issuer]
          : []),
    ]);
    const raw = tx.serialize();
    expect(raw.length).toBeLessThanOrEqual(1232);
    if (name === "lookup-create") expect(lookupSlot(raw)).toBe("512");
    else expect(() => lookupSlot(raw)).toThrow();
    const signature = await verifySignedTransaction(raw),
      slot = String(520 + rows.length);
    const keys = tx.message
      .getAccountKeys({ addressLookupTableAccounts: [table] })
      .keySegments()
      .flat()
      .map((k) => k.toBase58());
    const before = keys.map((k) => balances.get(k) ?? 0n);
    const after = before.slice();
    const fee = BigInt(c.baseFee) * BigInt(tx.signatures.length);
    const payerIndex = name.startsWith("pool-") ? 1 : 0;
    after[0] -= fee;
    let cost = fee;
    function fund(address: string, amount: bigint) {
      const index = keys.indexOf(address);
      if (index < tx.signatures.length || !tx.message.isAccountWritable(index))
        throw Error("Missing setup credit destination");
      after[index] += amount;
      after[payerIndex] -= amount;
      cost += amount;
    }
    const i = Number(name.split("-")[1]);
    if (name.startsWith("mint-")) {
      fund(assets[i].mint.toBase58(), BigInt(c.mint));
      fund(assets[i].metadata.toBase58(), BigInt(c.metadataRent) + 10000000n);
    } else if (name.startsWith("supply-")) {
      const owners =
        i === 3
          ? [x.liquidityAuthority]
          : [x.liquidityAuthority, x.grantTreasury, x.testReserveOwner];
      for (const owner of owners)
        fund(
          getAssociatedTokenAddressSync(
            assets[i].mint,
            new PublicKey(owner),
          ).toBase58(),
          BigInt(c.ata),
        );
    } else if (name.startsWith("pool-")) {
      const m = markets[i];
      fund(m.poolId.toBase58(), BigInt(c.pool));
      fund(m.observationId.toBase58(), BigInt(c.observation));
      fund(m.lpMint.toBase58(), BigInt(c.mint));
      for (const account of [
        m.vaultA,
        m.vaultB,
        getAssociatedTokenAddressSync(m.lpMint, creator.publicKey),
      ])
        fund(account.toBase58(), BigInt(c.ata));
      fund(
        snapshot.feeConfig.feeAccount,
        BigInt(snapshot.feeConfig.createPoolFee),
      );
    } else if (name === "prefund") {
      fund(
        x.grantTreasury,
        BigInt(budget.grantBudgetLamports) + BigInt(c.walletRent),
      );
      fund(
        x.relayer,
        BigInt(budget.relayerBudgetLamports) + BigInt(c.walletRent),
      );
    } else if (name === "lookup-create")
      fund(key.toBase58(), (128n + 56n) * perByte);
    else if (name === "lookup-extend-0")
      fund(key.toBase58(), 16n * 32n * perByte);
    else if (name === "lookup-extend-16")
      fund(key.toBase58(), 7n * 32n * perByte);
    else if (name === "registry") fund(registry.address, BigInt(c.registry));
    keys.forEach((address, i) => balances.set(address, after[i]));
    rows.push({
      name,
      signature,
      slot,
      state: "finalized",
      last_height: "999",
      cost: String(cost),
    });
    history.set(signature, {
      slot,
      transaction: [Buffer.from(raw).toString("base64"), "base64"],
      meta: {
        err: null,
        fee: String(fee),
        preBalances: before.map(String),
        postBalances: after.map(String),
      },
    });
  }
  const rpc = {
    request: async (method: string, args?: readonly unknown[]) => {
      expect(method).toBe("getTransaction");
      expect(args?.[1]).toMatchObject({ commitment: "finalized" });
      return history.get(String(args?.[0]));
    },
  };
  const max = rows.reduce((sum, row) => sum + BigInt(row.cost), 0n);
  expect(max).toBe(1213492350n);
  const check = () =>
    verifySteps(rpc, x.bootstrapAuthority, steps, rows, String(max));
  expect(await check()).toBe(21);
  await expect(
    verifySteps(rpc, x.bootstrapAuthority, steps, rows, String(max - 1n)),
  ).rejects.toThrow();
  await expect(
    verifySteps(rpc, x.bootstrapAuthority, steps, rows.slice(1), String(max)),
  ).rejects.toThrow();
  await expect(
    expectedSteps(x, config, snapshot.costs, budget, "511", table),
  ).rejects.toThrow("Lookup-table");
  // Simulate an interrupted lookup extension. The unobserved signature and
  // reservation must survive without advancing beyond the first 17 receipts.
  const file = path();
  const journal = new BootstrapJournal(file, x, max);
  try {
    journal.freeze("costs", snapshot.costs);
    journal.freeze("feeConfig", snapshot.feeConfig);
    journal.freeze("benchmarks", { isolated: true });
    journal.freeze("launchCapacity", { isolated: true });
    for (const [index, row] of rows.slice(0, 18).entries()) {
      const { name, signature, last_height, cost } = row;
      const bytes = Buffer.from(
        history.get(signature)!.transaction[0],
        "base64",
      );
      journal.record({ name, signature, last_height, cost, bytes });
      if (index < 17)
        journal.db
          .query("UPDATE steps SET state='finalized',slot=? WHERE name=?")
          .run(row.slot, row.name);
    }
  } finally {
    journal.close();
  }
  const previous = rows
    .slice(0, 17)
    .reverse()
    .map(({ signature, slot }) => ({
      signature,
      slot,
      err: null,
      confirmationStatus: "finalized",
    }));
  const audit = () =>
    auditBootstrapHistory(
      {
        async assertDevnet() {},
        async getAccount() {
          throw Error("Unexpected table read");
        },
        async request(method, params) {
          if (method === "getSignaturesForAddress") {
            expect(params).toEqual([
              x.bootstrapAuthority,
              {
                commitment: "finalized",
                minContextSlot: BigInt(rows[16].slot),
                limit: 17,
              },
            ]);
            return previous;
          }
          if (params?.[0] === rows[17].signature) return null;
          return rpc.request(method, params);
        },
      },
      file,
      x,
      launchInputSha256(x),
      max,
    );
  const pending = await audit();
  const observed = rows
    .slice(0, 17)
    .reduce((sum, row) => sum + BigInt(row.cost), 0n);
  expect(pending).toMatchObject({
    status: "unknown",
    step: "lookup-extend-0",
    unresolved: rows[17].signature,
    checkedThroughSlot: rows[16].slot,
    recordedLastValidBlockHeight: "999",
    observedDebitLamports: String(observed),
    reservedLamports: String(observed + BigInt(rows[17].cost)),
  });
  expect(pending.verified).toHaveLength(17);
  previous[8].signature = rows[17].signature;
  await expect(audit()).rejects.toThrow("payer history");
  previous.pop();
  await expect(audit()).rejects.toThrow();

  const pool = history.get(rows[8].signature)!.meta;
  const originalPool = pool.postBalances.slice();
  pool.postBalances[0] = String(BigInt(pool.postBalances[0]) - 1n);
  pool.postBalances[1] = String(BigInt(pool.postBalances[1]) + 1n);
  await expect(check()).rejects.toThrow("native effects");
  pool.postBalances = originalPool;
  const funding = history.get(rows[11].signature)!.meta;
  const originalFunding = funding.postBalances.slice();
  [funding.postBalances[1], funding.postBalances[2]] = [
    funding.postBalances[2],
    funding.postBalances[1],
  ];
  await expect(check()).rejects.toThrow("fee-wallet");
  funding.postBalances = originalFunding;
  funding.preBalances[1] = "1";
  funding.postBalances[1] = String(BigInt(funding.postBalances[1]) + 1n);
  await expect(check()).rejects.toThrow("fee-wallet");
  funding.preBalances[1] = "0";
  funding.postBalances[1] = String(BigInt(funding.postBalances[1]) - 1n);
  const first = history.get(rows[0].signature)!.meta;
  first.fee = "9999";
  await expect(check()).rejects.toThrow("receipt fee");
  first.fee = "10000";
  first.postBalances = first.preBalances.slice();
  first.postBalances[0] = String(BigInt(first.preBalances[0]) - 10000n);
  await expect(check()).rejects.toThrow("native effects");
  history.set(rows[0].signature, history.get(rows[1].signature)!);
  await expect(check()).rejects.toThrow("reviewed message");
});

test("prefunding preserves each payer's rent outside the spending limits, including one attempt", async () => {
  const x = { ...input, relayerBudgetLamports: "10000" };
  const { registry } = await identities(x);
  const b = budgetFor(x, registry, snapshot.costs);
  const instructions = prefund(x, b, snapshot.costs.walletRent);
  const reserve = BigInt(snapshot.costs.walletRent);
  expect(reserve).toBeGreaterThan(0n);
  expect(b.relayerBudgetLamports).toBe("10000");
  expect(instructions[0].data.readBigUInt64LE(4)).toBe(
    BigInt(b.grantBudgetLamports) + reserve,
  );
  expect(instructions[1].data.readBigUInt64LE(4)).toBe(10000n + reserve);
  expect(() =>
    budgetFor(
      { ...x, relayerBudgetLamports: String(U64_MAX) },
      registry,
      snapshot.costs,
    ),
  ).toThrow();
  expect(() => prefund(x, b, "0")).toThrow();
});
test("bootstrap enforces the reserve wallet pin and exact supply, later audits permit burns only", () => {
  const pins = {
    FOLIOCASH_BOOTSTRAP_AUTHORITY: input.bootstrapAuthority,
    FOLIOCASH_PROGRAM_ID: input.programAddress,
    FOLIOCASH_UPGRADE_AUTHORITY: input.upgradeAuthority,
    FOLIOCASH_TEST_RESERVE_OWNER: input.testReserveOwner,
  };
  checkOperatorPins(input, pins);
  expect(() =>
    checkOperatorPins(input, {
      ...pins,
      FOLIOCASH_TEST_RESERVE_OWNER: offline(),
    }),
  ).toThrow();
  const mint = {
    supply: "100",
    mintAuthority: null,
    address: offline(),
    decimals: 6 as const,
  };
  checkSupply(mint, "100", "initial");
  checkSupply({ ...mint, supply: "99" }, "100", "running");
  expect(() =>
    checkSupply({ ...mint, supply: "99" }, "100", "initial"),
  ).toThrow();
  expect(() =>
    checkSupply({ ...mint, supply: "101" }, "100", "running"),
  ).toThrow();
  expect(() =>
    checkSupply({ ...mint, mintAuthority: offline() }, "100", "running"),
  ).toThrow();
});

test("bootstrap recovers a finalized signature whose status cache is empty after expiry", async () => {
  const h = harness(path());
  await expect(h.run()).rejects.toThrow("connection lost");
  const sig = h.store.get("step")!.signature;
  h.restart();
  h.state.height = "41";
  h.state.historyOnly = true;
  expect((await h.run()).signature).toBe(sig);
  expect(h.store.get("step")?.state).toBe("finalized");
  expect((await h.run()).slot).toBe("17");
  expect(h.sends).toBe(1);
  h.store.close();
});

test("the lookup seed must come from finalized slot history even after skipped banks", () => {
  const data = Buffer.alloc(88);
  data.writeBigUInt64LE(2n);
  data.writeBigUInt64LE(111n, 8);
  data.writeBigUInt64LE(108n, 48);
  const account = {
    address: SYSVAR_SLOT_HASHES_PUBKEY.toBase58(),
    owner: "Sysvar1111111111111111111111111111111111111",
    executable: false,
    lamports: "1",
    data,
    contextSlot: "113",
  };
  expect(recentLookupSlot(account)).toBe("111");
  expect(() => recentLookupSlot({ ...account, contextSlot: "111" })).toThrow();
  expect(() => recentLookupSlot({ ...account, address: offline() })).toThrow();
  expect(() => recentLookupSlot({ ...account, owner: offline() })).toThrow();
  expect(() =>
    recentLookupSlot({ ...account, data: data.subarray(0, 48) }),
  ).toThrow();
  data.writeBigUInt64LE(0n);
  expect(() => recentLookupSlot(account)).toThrow();
});

test("deployment estimate reads the exact loader, ProgramData and temporary buffer lengths only on devnet", async () => {
  const sizes: number[] = [];
  let checked = false;
  const rpc = {
    assertDevnet: async () => {
      checked = true;
    },
    request: async (method: string, params: unknown[]) => {
      expect(checked).toBeTrue();
      expect(method).toBe("getMinimumBalanceForRentExemption");
      sizes.push(params[0] as number);
      return String(params[0]);
    },
  } as unknown as DevnetRpc;
  expect(await programRent(rpc, 67024)).toEqual({
    bytes: 67024,
    accountRent: "67105",
    temporaryBufferRent: "67061",
    conservativeWorkingBalanceBeforeFees: "134166",
  });
  expect(sizes).toEqual([36, 67069, 67061]);
  await expect(programRent(rpc, 0)).rejects.toThrow();
  rpc.assertDevnet = async () => {
    throw Error("Wrong network");
  };
  await expect(programRent(rpc, 67024)).rejects.toThrow("Wrong network");
  expect(sizes).toHaveLength(3);
});
