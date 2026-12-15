/**
 * Isolated T04 test. This file takes no deployment settings or signing keys.
 * The real providers, network, release authority and release binary are deliberately absent.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  createBurnCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { type DevnetConfig, U64Schema } from "@foliocash/contracts";
import {
  deriveAta,
  validateMint,
  validateTokenAccount,
  decodeTransaction,
} from "@foliocash/sdk";
import {
  createBenchmarks,
  loadPools,
  observePrices,
  parsePrices,
} from "@foliocash/planner";
import { bindRuntime, manifestHash } from "@foliocash/service-auth";
import { checkLaunch } from "../apps/worker/src/launch";
import { rawResponse } from "../packages/planner/tests/references";
import { attest, auditLaunch, prefund, splitSupply } from "./bootstrap/audit";
import { preview } from "./bootstrap/index";
import {
  rent,
  resources,
  readFeeConfig,
  RESERVES,
  treasuryCoverage,
} from "./bootstrap/funding";
import { budgetFor, identities } from "./bootstrap/input";
import { BootstrapJournal, Operator, signerCost } from "./bootstrap/journal";
import { BootstrapOperator } from "./bootstrap/bootstrap-guards";
import { auditBootstrapHistory } from "./bootstrap/history";
import { recoverFirstExtension } from "./bootstrap/recover-extension";
import {
  extensionName,
  readExtensionArchive,
} from "./bootstrap/extension-archive";
import {
  createMint,
  allocateSupply,
  revokeMint,
  verifyMetadata,
} from "./bootstrap/mints";
import { poolInstruction } from "./bootstrap/pools";
import {
  installRegistry,
  lookupSlot,
  verifyLaunch,
} from "./bootstrap/registry";
import { studyCapacity, verifyCapacity } from "./bootstrap/stress";
import { withBootstrapValidator, type Lab } from "./bootstrap-lab/validator";

const maximum = 3_000_000_000n;
async function inspectHistory(lab: Lab, journal: BootstrapJournal) {
  const rows = z
    .array(
      z.object({
        signature: z.string(),
        slot: U64Schema,
        name: z.string(),
        cost: U64Schema,
        state: z.literal("finalized"),
      }),
    )
    .length(21)
    .parse(journal.summary());
  return Promise.all(
    rows.map(async (row) => {
      const stored = journal.get(row.name)!;
      const result = z
        .object({
          slot: z.literal(row.slot),
          transaction: z.tuple([
            z.literal(Buffer.from(stored.bytes).toString("base64")),
            z.literal("base64"),
          ]),
          meta: z.object({
            err: z.null(),
            fee: U64Schema,
            computeUnitsConsumed: U64Schema,
            preBalances: z.array(U64Schema),
            postBalances: z.array(U64Schema),
          }),
        })
        .parse(
          await lab.rpc.request("getTransaction", [
            row.signature,
            {
              commitment: "finalized",
              encoding: "base64",
              maxSupportedTransactionVersion: 0,
            },
          ]),
        );
      const debit = signerCost(stored.bytes, result.meta);
      assert.equal(debit, BigInt(row.cost));
      assert(stored.bytes.length <= 1232);
      const tx = decodeTransaction(stored.bytes);
      return {
        ...row,
        bytes: stored.bytes.length,
        signatures: tx.signatures.length,
        computeUnits: result.meta.computeUnitsConsumed,
        feeLamports: result.meta.fee,
        actualSignerDebitLamports: String(debit),
      };
    }),
  );
}
async function launch(lab: Lab) {
  const {
    x,
    creator,
    issuer,
    payer,
    rpc,
    executable,
    cpmmState: cpmm,
    cpmmRead,
  } = lab;
  const { registry, assets, allocation, markets } = await identities(x);
  const { estimates } = await preview(x, rpc);
  const costs = await resources(rpc),
    budget = budgetFor(x, registry, costs),
    feeConfig = await readFeeConfig(rpc, x.ammConfigIndex);
  const signerBalances = async () => {
    const { accounts } = await rpc.getMultipleAccounts(
      [x.bootstrapAuthority, x.liquidityAuthority, x.mintAuthority],
      { commitment: "finalized" },
    );
    return accounts.map((a) => BigInt(a?.lamports ?? "0"));
  };
  const before = await signerBalances();
  const metadataCosts: Array<{
    bytes: number;
    rentLamports: string;
    feeLamports: string;
    totalLamports: string;
  }> = [];
  const file = join(lab.tmp, "bootstrap.sqlite");
  const mints = registry.sources.map((s) => s.mint),
    t0 = Date.now() - 60_000;
  const benchmarks = createBenchmarks(
    mints,
    parsePrices(rawResponse(undefined, t0), t0),
    t0,
  );
  let journal = new BootstrapJournal(file, x, maximum);
  journal.freeze("costs", costs);
  journal.freeze("feeConfig", feeConfig);
  journal.freeze("benchmarks", benchmarks);
  const readHistory = () =>
    auditBootstrapHistory(rpc, file, x, manifestHash(x), maximum);
  let op = new BootstrapOperator(rpc, journal, payer, x);
  const submit = rpc.send.bind(rpc);
  const readStatus = rpc.getSignatureStatus.bind(rpc);
  let broadcasts = 0;
  let dropped: string | null = null;
  let discardedSupply: Uint8Array | undefined;
  let repeatedSupply = false;
  let missingStatuses = 0;
  rpc.getSignatureStatus = async (signature) => {
    if (signature === dropped) {
      missingStatuses++;
      return null;
    }
    return readStatus(signature);
  };
  rpc.send = async (bytes) => {
    const waiting = journal.db
      .query<
        { bytes: Uint8Array },
        []
      >("SELECT bytes FROM steps WHERE state='submitted'")
      .all();
    assert.equal(waiting.length, 1);
    assert.deepEqual(waiting[0].bytes, bytes);
    if (broadcasts === 1) {
      if (!discardedSupply) {
        discardedSupply = Uint8Array.from(bytes);
        throw Error("Injected lost packet before the first local allocation");
      }
      assert.deepEqual(bytes, discardedSupply);
      repeatedSupply = true;
    }
    broadcasts++;
    if (broadcasts === 1) {
      dropped = await submit(bytes);
      throw Error("Injected lost RPC reply after local mint landed");
    }
    return submit(bytes);
  };
  try {
    for (const [i, asset] of assets.entries()) {
      const mint = {
        instructions: createMint(
          payer.publicKey,
          issuer.publicKey,
          asset,
          costs.mint,
        ),
      };
      const original = await op.perform("mint-" + i, mint, [issuer]);
      if (i === 0) {
        journal.close();
        const partial = await readHistory();
        assert(partial.status === "partial");
        assert.equal(partial.verified.length, 1);
        assert.equal(partial.nextStep, "supply-0");
        assert.equal(partial.verified[0].signature, original.signature);
        journal = new BootstrapJournal(file, x, maximum);
        op = new BootstrapOperator(rpc, journal, payer, x);
        assert.deepEqual(await op.perform("mint-0", mint, [issuer]), original);
        assert.equal(broadcasts, 1);
        assert.equal(dropped, original.signature);
        assert(missingStatuses > 0);
      }
      const split = splitSupply(x, allocation, i);
      await op.perform(
        "supply-" + i,
        {
          instructions: allocateSupply(
            payer.publicKey,
            issuer.publicKey,
            asset.mint,
            split,
          ),
        },
        [issuer],
      );
      if (i === 0) assert(repeatedSupply && broadcasts === 2);
      const mintKey = asset.mint.toBase58();
      const destinations = split.map((a) =>
        deriveAta(a.owner.toBase58(), mintKey),
      );
      const {
        accounts: [mintAccount, meta, ...balances],
      } = await rpc.getMultipleAccounts(
        [mintKey, asset.metadata.toBase58(), ...destinations],
        { commitment: "finalized" },
      );
      assert(mintAccount);
      const info = validateMint(mintAccount, mintKey);
      assert.equal(
        info.supply,
        (allocation.sources[i] ?? allocation.settlement).supply,
      );
      assert.equal(info.mintAuthority, x.mintAuthority);
      verifyMetadata(asset, meta, x.mintAuthority);
      assert(meta);
      const rentLamports = await rent(rpc, meta.data.length);
      const feeLamports = BigInt(meta.lamports) - rentLamports;
      assert.equal(feeLamports, 10_000_000n);
      metadataCosts.push({
        bytes: meta.data.length,
        rentLamports: String(rentLamports),
        feeLamports: String(feeLamports),
        totalLamports: meta.lamports,
      });
      for (const [j, slot] of split.entries()) {
        const token = balances[j];
        assert(token);
        assert.equal(
          validateTokenAccount(token, {
            mint: mintKey,
            address: destinations[j],
            authority: slot.owner.toBase58(),
          }).amount,
          slot.amount,
        );
      }
      console.log(
        "LOCAL finalized immutable metadata, mint and verified allocations",
        asset.symbol,
        info.supply,
      );
    }
    const feeBefore = await rpc.getAccount(feeConfig.feeAccount, {
      commitment: "finalized",
    });
    assert(feeBefore);
    for (const [i, m] of markets.entries()) {
      await op.perform(
        "pool-" + i,
        { instructions: [poolInstruction(m, creator.publicKey, RESERVES[i])] },
        [creator],
      );
      console.log("LOCAL finalized pool", i);
    }
    const feeAfter = await rpc.getAccount(feeConfig.feeAccount, {
      commitment: "finalized",
    });
    assert(feeAfter);
    const poolFees = BigInt(feeAfter.lamports) - BigInt(feeBefore.lamports);
    assert.equal(poolFees, 3n * BigInt(feeConfig.createPoolFee));
    const initialPools = await loadPools(rpc, registry);
    for (const [i, pool] of initialPools.pools.entries()) {
      assert.equal(pool.sourceReserve, RESERVES[i]);
      assert.equal(pool.settlementReserve, RESERVES[i]);
    }
    const now = Date.now();
    const references = observePrices(
      benchmarks,
      parsePrices(rawResponse(undefined, now), now),
      now,
    );
    const inputs = { registry, budget, benchmarks, initialPools };
    const capacity = studyCapacity({
      ...inputs,
      references,
      observedAt: Date.now(),
    });
    assert.equal(capacity.status, "complete");
    verifyCapacity(capacity, inputs);
    journal.freeze("launchCapacity", { initialPools, capacity });
    await op.perform("prefund", {
      instructions: prefund(x, budget, costs.walletRent),
    });
    const opening: DevnetConfig = {
      registry,
      planner: x.planner,
      genesisHash: x.genesisHash,
    };
    const treasury = await treasuryCoverage(rpc, opening, budget);
    assert(treasury.fullyFunded);
    assert.equal(treasury.remainingClaimCapacityByBalance, x.claimLimit);
    assert.equal(
      BigInt(treasury.relayerLamports),
      BigInt(x.relayerBudgetLamports) + BigInt(costs.walletRent),
    );
    assert.equal(
      BigInt(treasury.nativeLamports),
      BigInt(budget.grantBudgetLamports) + BigInt(costs.walletRent),
    );
    for (const [i, a] of assets.entries())
      await op.perform(
        "revoke-" + i,
        { instructions: [revokeMint(a.mint, issuer.publicKey)] },
        [issuer],
      );
    console.log("LOCAL verified treasuries, capacity and mint revocations");
    // Interrupt after durable preparation but before the signed simulation.
    const normalStatus = rpc.getSignatureStatus;
    rpc.getSignatureStatus = async (signature) => {
      if (journal.get(extensionName)?.signature === signature)
        throw Error("Injected pause after extension preparation");
      return normalStatus(signature);
    };
    try {
      await assert.rejects(
        installRegistry(op, registry, x.planner),
        /Injected pause/,
      );
    } finally {
      rpc.getSignatureStatus = normalStatus;
    }
    const original = journal.get(extensionName)!;
    assert.equal(original.state, "prepared");
    assert.equal(broadcasts, 17);
    const witness = await lab.anotherReader();
    const replace = (signature = original.signature) =>
      recoverFirstExtension(op, witness, x, manifestHash(x), signature);
    await assert.rejects(
      replace(journal.get("lookup-create")!.signature),
      /exact prepared/,
    );
    await assert.rejects(replace(), /past finalized expiry/);
    assert.deepEqual(journal.get(extensionName), original);
    const deadline = Date.now() + 150_000;
    while (
      BigInt(
        String(
          await rpc.request("getBlockHeight", [{ commitment: "finalized" }]),
        ),
      ) <= BigInt(original.last_height)
    ) {
      assert(Date.now() < deadline, "Did not reach table extension expiry");
      await Bun.sleep(500);
    }
    await assert.rejects(
      installRegistry(op, registry, x.planner),
      /Expired, unresolved/,
    );
    assert.equal(broadcasts, 17);
    const witnessAccounts = witness.getMultipleAccounts.bind(witness);
    for (const field of ["payer", "table", "registry"]) {
      witness.getMultipleAccounts = async (addresses, options) => {
        const result = await witnessAccounts(addresses, options);
        const accounts = [...result.accounts];
        if (field === "payer")
          accounts[1] = {
            ...accounts[1]!,
            lamports: String(BigInt(accounts[1]!.lamports) - 1n),
          };
        else if (field === "table")
          accounts[0] = {
            ...accounts[0]!,
            data: Buffer.concat([accounts[0]!.data, Buffer.alloc(32)]),
          };
        else accounts[2] = accounts[0];
        return { ...result, accounts };
      };
      try {
        await assert.rejects(replace(), /Unexpected payer, registry or table/);
      } finally {
        witness.getMultipleAccounts = witnessAccounts;
      }
      assert.deepEqual(journal.get(extensionName), original);
      assert.equal(readExtensionArchive(journal), undefined);
      assert.equal(broadcasts, 17);
    }
    const renewed = await replace();
    assert.equal(broadcasts, 18);
    assert.equal(renewed.expired, original.signature);
    assert.notEqual(renewed.replacement, original.signature);
    assert.equal(journal.get(extensionName)?.signature, renewed.replacement);
    const archived = readExtensionArchive(journal)!;
    assert.equal(
      archived.bytes,
      Buffer.from(original.bytes).toString("base64"),
    );
    await assert.rejects(replace(renewed.replacement), /Only one/);
    assert.equal(broadcasts, 18);
    console.log(
      "LOCAL verified one prepared extension expiry, replacement and second replacement refusal",
    );
    const config = await installRegistry(op, registry, x.planner);
    const verified = await verifyLaunch(rpc, x, config, "initial");
    const manifest = attest(
      {
        inputHash: manifestHash(x),
        benchmarkHash: manifestHash(benchmarks),
        configHash: manifestHash(config),
        budgetHash: manifestHash(budget),
        cpmm,
        cpmmRead,
        costs,
        lookupSlot: lookupSlot(journal.get("lookup-create")!.bytes),
        verifiedAt: new Date().toISOString(),
        genesisHash: x.genesisHash,
        executable,
        ...verified,
        allocation,
        feeConfig,
        initialPools,
        capacity,
        treasury,
        transactions: journal.summary(),
        budgetLimit: String(maximum),
      },
      payer,
    );
    const audit = await auditLaunch(
      rpc,
      x,
      config,
      executable,
      verified,
      manifest,
      budget,
      benchmarks,
    );
    assert.equal(audit.finalized, 21);
    const report = bindRuntime(manifest, config, budget, benchmarks, x);
    await checkLaunch(rpc, { config, budget, report, benchmarks });
    const rows = await inspectHistory(lab, journal);
    assert.equal(broadcasts, rows.length);
    const setupBroadcasts = broadcasts;
    // A second invocation must reuse the seed slot and all five existing
    // lookup and registry signatures, even when the live slot is different.
    assert.deepEqual(await installRegistry(op, registry, x.planner), config);
    assert.equal(broadcasts, setupBroadcasts);
    const debit = rows.reduce(
      (sum, row) => sum + BigInt(row.actualSignerDebitLamports),
      0n,
    );
    assert(debit <= maximum);
    const after = await signerBalances();
    const [bootstrap, liquidity, issuance] = before.map(
      (amount, i) => amount - after[i],
    );
    assert.equal(bootstrap + liquidity + issuance, debit);
    assert.equal(estimates.bootstrapAuthority, String(bootstrap));
    assert.equal(estimates.liquidityAuthority, String(liquidity));
    assert.equal(estimates.combinedDebit, String(debit));
    assert.equal(issuance, 0n);
    assert.equal(
      liquidity,
      3n *
        (BigInt(feeConfig.createPoolFee) +
          BigInt(costs.pool) +
          BigInt(costs.observation) +
          3n * BigInt(costs.ata) +
          BigInt(costs.mint)),
    );
    const signatureCount = rows.reduce((sum, row) => sum + row.signatures, 0);
    const networkFees = rows.reduce(
      (sum, row) => sum + BigInt(row.feeLamports),
      0n,
    );
    const history = await readHistory();
    assert.equal(history.status, "finalized");
    assert.deepEqual(history.retiredExtension, {
      name: extensionName,
      signature: original.signature,
      replacement: renewed.replacement,
    });
    assert.equal(history.verified.length, 21);
    assert.equal(history.observedDebitLamports, String(debit));
    assert.equal(history.observedFeesLamports, String(networkFees));
    assert.equal(broadcasts, setupBroadcasts);
    console.log(
      "LOCAL audited first and all 21 setup receipts without a signer",
    );
    assert.equal(networkFees, BigInt(signatureCount) * BigInt(costs.baseFee));
    const lookup = await rpc.getAccount(verified.lookupTable, {
      commitment: "finalized",
    });
    assert(lookup);
    assert.equal(BigInt(lookup.lamports), await rent(rpc, lookup.data.length));
    const allMetadata = metadataCosts.reduce(
      (sum, row) => sum + BigInt(row.totalLamports),
      0n,
    );
    assert.equal(estimates.signatureFees, String(networkFees));
    assert.equal(estimates.metadataRentAndCreateFees, String(allMetadata));
    assert.equal(costs.alt, lookup.lamports);
    assert.equal(
      bootstrap,
      4n * BigInt(costs.mint) +
        10n * BigInt(costs.ata) +
        BigInt(costs.registry) +
        BigInt(lookup.lamports) +
        BigInt(treasury.nativeLamports) +
        BigInt(treasury.relayerLamports) +
        allMetadata +
        networkFees,
    );
    console.log(
      "LOCAL reconstructed",
      rows.length,
      "finalized setup transactions, exact debit",
      String(debit),
    );
    // A holder may exercise SPL's burn permission after issuance. Revalidate
    // against the signed maximum while keeping exact launch checks strict.
    journal.close();
    journal = new BootstrapJournal(
      join(lab.tmp, "holder.sqlite"),
      { holder: x.testReserveOwner },
      100_000n,
    );
    const token = assets[0].mint;
    const burn = await new Operator(rpc, journal, payer).perform(
      "burn",
      {
        instructions: [
          createBurnCheckedInstruction(
            getAssociatedTokenAddressSync(token, lab.reserve.publicKey),
            token,
            lab.reserve.publicKey,
            1n,
            6,
          ),
        ],
      },
      [lab.reserve],
    );
    assert.equal(broadcasts, setupBroadcasts + 1);
    const running = await verifyLaunch(rpc, x, config);
    assert.equal(
      BigInt(verified.mints[0].supply) - BigInt(running.mints[0].supply),
      1n,
    );
    await assert.rejects(
      verifyLaunch(rpc, x, config, "initial"),
      /Mint supply/,
    );
    const post = await auditLaunch(
      rpc,
      x,
      config,
      executable,
      running,
      manifest,
      budget,
      benchmarks,
    );
    assert.equal(post.finalized, audit.finalized);
    await checkLaunch(rpc, { config, budget, report, benchmarks });
    console.log(
      "LOCAL post-launch burn and signed-history revalidation passed",
    );
    return {
      scope:
        "Local validator only. Real SPL Token, Metaplex, Raydium and FolioCash fixture SBF. Synthetic AMM configuration, fee account, references and identities. No release binary, live signatures, CoinGecko or deployed launch.",
      checkedAt: new Date().toISOString(),
      genesis: lab.genesis,
      programHash: x.programSha256,
      cpmmHash: cpmm.sha256,
      metadataHash: lab.metadataHash,
      registry: verified.registry,
      registryHash: verified.registryHash,
      lookupTable: verified.lookupTable,
      mints: verified.mints,
      allocation,
      lps: verified.lps,
      initialPools: initialPools.pools.map(
        ({ pool, sourceReserve, settlementReserve, sourceTokenIndex }) => ({
          pool,
          sourceReserve,
          settlementReserve,
          sourceTokenIndex,
        }),
      ),
      costs,
      treasury,
      relayerLimit: x.relayerBudgetLamports,
      threePoolFeeLamports: String(poolFees),
      funding: {
        estimatedCombinedDebit: estimates.combinedDebit,
        metadataCosts,
        lookupBytes: lookup.data.length,
        lookupRentLamports: lookup.lamports,
        signatureCount,
        networkFeeLamports: String(networkFees),
        bootstrapDebitLamports: String(bootstrap),
        liquidityDebitLamports: String(liquidity),
        issuerDebitLamports: String(issuance),
      },
      totals: {
        broadcasts: setupBroadcasts,
        finalized: audit.finalized,
        signerDebitLamports: String(debit),
        limitLamports: String(maximum),
      },
      journalReplay: {
        droppedReply: dropped,
        missingStatuses,
        extraBroadcasts: setupBroadcasts - rows.length,
      },
      holderBurn: {
        ...burn,
        state: journal.get("burn")!.state,
        mint: token.toBase58(),
        amount: "1",
        supplyAfter: running.mints[0].supply,
        postAuditFinalized: post.finalized,
      },
      rows,
    };
  } finally {
    journal.close();
  }
}
if (import.meta.main) {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  assert(args.length === 0 || (args.length === 1 && args[0] === "--record"));
  const evidence = await withBootstrapValidator(launch);
  if (args[0] === "--record")
    await writeFile(
      "artifacts/bootstrap-local.json",
      JSON.stringify(evidence, null, 2) + "\n",
    );
}
