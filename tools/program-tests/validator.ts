/** Local tests with real signed transactions and the pinned Raydium executable. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  Keypair,
  SystemProgram,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import { z } from "zod";
import {
  CPMM_PROGRAM,
  DEVNET_GENESIS_HASH,
  SOURCE_INDICES,
  type AccountRead,
  type ExecutionLeg,
  type ExecuteBatchParams,
  type MandateView,
  type SourceIndex,
} from "@foliocash/contracts";
import {
  buildCancelInstruction,
  buildCreateAndFundInstruction,
  buildExecuteBatchInstruction,
  buildRecoverInstruction,
  deriveAta,
  readExecutionReceipt,
  verifyMandateAccount,
} from "@foliocash/sdk";
import { testGates } from "./validator-gates";
import { measureSetup } from "../measure-setup";
import { withLocalValidator } from "./loopback";
import { loadLaunchCopy } from "./launch-copy";
import { compareProbes, rehearse } from "./rehearsal";
assert(
  process.argv.length === 2 ||
    (process.argv.length === 3 &&
      ["--sdk-fixtures", "--gate-selftest"].includes(process.argv[2])) ||
    (process.argv.length === 4 && process.argv[2] === "--launch-selftest"),
);
const exportSdk = process.argv[2] === "--sdk-fixtures";
const launchCopy =
  process.argv[2] === "--launch-selftest"
    ? await loadLaunchCopy(process.argv[3])
    : undefined;
const gateSelftest = !!launchCopy || process.argv[2] === "--gate-selftest";
const receipts: Record<string, unknown>[] = [];
const sha = (d: Uint8Array | string) =>
  createHash("sha256").update(d).digest("hex");
await withLocalValidator(
  {
    ownerSourceAmount: gateSelftest ? 2_000_000_000n : undefined,
    freezeTable: gateSelftest,
    launchCopy,
  },
  async (h) => {
    const {
      registry,
      owner,
      planner,
      relayer,
      recipient,
      ownerId,
      plannerId,
      submit,
      state,
      account,
      read,
      rows,
      slot,
      genesis,
      table,
      url,
      tmp,
      programHash,
      cpmmHash,
      rpc,
    } = h;
    const leg = (
      sourceIndex: SourceIndex,
      amountIn: string,
      minOut = "0",
    ): ExecutionLeg => ({ sourceIndex, amountIn, minOut });
    const rehearsal = launchCopy ? await rehearse(h) : undefined;
    const pricing = rehearsal?.prices;
    async function setup(
      mode: "patient" | "complete_only",
      nonceHex: string,
      input:
        | [string, string, string]
        | NonNullable<typeof pricing>["templates"]["patient"],
      target = "750000000",
      surplus = "10000000",
    ) {
      const { durationSeconds, ...fixed } = Array.isArray(input)
        ? {
            mode,
            target,
            surplus,
            caps: input,
            durationSeconds: "3600",
            floors: [
              { num: "9", den: "10" },
              { num: "9", den: "10" },
              { num: "9", den: "10" },
            ] as MandateView["terms"]["floors"],
          }
        : input;
      const terms: MandateView["terms"] = {
        ...fixed,
        expiresAtUnixSeconds: String(
          BigInt(Date.now()) / 1000n + BigInt(durationSeconds),
        ),
      };
      assert.equal(mode, terms.mode);
      const plan = buildCreateAndFundInstruction(registry, {
        owner: ownerId,
        planner: plannerId,
        recipient: gateSelftest ? ownerId : recipient,
        nonceHex,
        terms,
      });
      await submit("fund-" + mode, owner, [], plan);
      const m = await state(plan.accounts[4].address);
      assert.equal(m.accounting.raised, "0");
      assert.deepEqual(m.terms, terms);
      for (const i of SOURCE_INDICES) {
        const vault = await account(
          deriveAta(m.address, registry.sources[i].mint),
        );
        assert.equal(vault.data.length, 165);
        assert.equal(balance(vault), BigInt(terms.caps[i]));
      }
      return m;
    }
    function balance(a: AccountRead) {
      return Buffer.from(a.data).readBigUInt64LE(64);
    }
    function serializable(a: AccountRead) {
      return { ...a, data: Buffer.from(a.data).toString("base64") };
    }
    async function snapshot(m: MandateView) {
      const accounts = await read([
        m.address,
        m.recipientAta,
        registry.sources[0].ammConfig,
        ...registry.sources.flatMap((s) => [
          deriveAta(m.address, s.mint),
          s.pool,
          s.sourceVault,
          s.settlementVault,
          s.observation,
        ]),
      ]);
      assert(accounts.every((a): a is AccountRead => !!a));
      const digest = sha(
        JSON.stringify(
          accounts.map((a) => [
            a.address,
            a.owner,
            a.lamports,
            a.executable,
            Buffer.from(a.data).toString("base64"),
          ]),
        ),
      );
      const config = Buffer.from(accounts[2].data);
      const rate = (offset: number) =>
        config.readBigUInt64LE(offset).toString();
      const pools = registry.sources.map((s, i) => {
        assert.equal(s.ammConfig, accounts[2].address);
        const start = 3 + 5 * i;
        const pool = Buffer.from(accounts[start + 1].data);
        const accrued = (index: number) => ({
          protocol: pool.readBigUInt64LE(341 + 8 * index).toString(),
          fund: pool.readBigUInt64LE(357 + 8 * index).toString(),
          creator: pool.readBigUInt64LE(397 + 8 * index).toString(),
        });
        return {
          sourceIndex: i,
          sourceTokenIndex: s.sourceTokenIndex,
          mandateBalance: balance(accounts[start]).toString(),
          sourceBalance: balance(accounts[start + 2]).toString(),
          settlementBalance: balance(accounts[start + 3]).toString(),
          sourceAccrued: accrued(s.sourceTokenIndex),
          settlementAccrued: accrued(1 - s.sourceTokenIndex),
          feeOn: pool[389],
          enableCreatorFee: pool[390] === 1,
          tradeFeeRate: rate(12),
          protocolFeeRate: rate(20),
          fundFeeRate: rate(28),
          creatorFeeRate: rate(108),
        };
      });
      return {
        digest,
        pools,
        cash: balance(accounts[1]),
        mandate: accounts[0],
      };
    }
    async function trade(
      name: string,
      m: MandateView,
      kind: ExecuteBatchParams["kind"],
      legs: ExecutionLeg[],
      table: AddressLookupTableAccount,
      expected?: string,
      sequence = m.accounting.sequence,
    ) {
      const pre = await snapshot(m);
      const params = {
        kind,
        expectedSequence: sequence,
        validUntilSlot: String((await slot()) + 75n),
        legs,
      };
      const r = await submit(
        name,
        relayer,
        [planner],
        buildExecuteBatchInstruction(registry, m, params),
        table,
        expected,
      );
      const post = await snapshot(m);
      Object.assign(rows[rows.length - 1], {
        preStateDigest: pre.digest,
        postStateDigest: post.digest,
      });
      if (expected) {
        assert.equal(pre.digest, post.digest);
        assert(!r.record);
      } else {
        assert.notEqual(pre.digest, post.digest);
        assert(r.record);
        const actual = verifyMandateAccount(post.mandate, m.address, registry);
        assert.deepEqual(
          verifyMandateAccount(pre.mandate, m.address, registry),
          m,
        );
        assert.equal(r.record.mandate, m.address);
        assert.equal(r.record.sequenceBefore, m.accounting.sequence);
        assert.equal(r.record.sequenceAfter, actual.accounting.sequence);
        assert.equal(r.record.raisedBefore, m.accounting.raised);
        assert.equal(r.record.raisedAfter, actual.accounting.raised);
        assert.equal(r.record.legs.length, r.swaps);
        const observedLegs = r.record.legs.map((l, i) => {
          assert.equal(legs[i].sourceIndex, l.sourceIndex);
          assert.equal(legs[i].amountIn, l.debit);
          const a = pre.pools[l.sourceIndex],
            b = post.pools[l.sourceIndex];
          assert.equal(
            BigInt(a.mandateBalance) - BigInt(b.mandateBalance),
            BigInt(l.debit),
          );
          assert.equal(
            BigInt(b.sourceBalance) - BigInt(a.sourceBalance),
            BigInt(l.debit),
          );
          assert.equal(
            BigInt(a.settlementBalance) - BigInt(b.settlementBalance),
            BigInt(l.credit),
          );
          return {
            ...a,
            amountIn: l.debit,
            credit: l.credit,
            sourceBalanceAfter: b.sourceBalance,
            settlementBalanceAfter: b.settlementBalance,
            sourceAccruedAfter: b.sourceAccrued,
            settlementAccruedAfter: b.settlementAccrued,
          };
        });
        assert.equal(
          post.cash - pre.cash,
          observedLegs.reduce((n, l) => n + BigInt(l.credit), 0n),
        );
        assert.equal(
          post.cash - pre.cash,
          BigInt(actual.accounting.raised) - BigInt(m.accounting.raised),
        );
        for (const i of SOURCE_INDICES) {
          const sold = observedLegs.find((l) => l.sourceIndex === i);
          if (!sold) assert.deepEqual(pre.pools[i], post.pools[i]);
          assert.equal(
            BigInt(actual.accounting.spent[i]) - BigInt(m.accounting.spent[i]),
            BigInt(sold?.amountIn ?? "0"),
          );
        }

        const receipt = await readExecutionReceipt(rpc, {
          signature: r.signature,
          registry,
          mandate: m,
          params,
          transactionBytes: Buffer.from(r.transaction.transaction[0], "base64"),
        });
        assert.deepEqual(receipt, {
          ...r.record,
          slot: r.transaction.slot,
          signature: r.signature,
        });
        Object.assign(rows[rows.length - 1], {
          observedLegs,
          receiptVerified: true,
        });
        if (exportSdk) {
          receipts.push({
            signature: r.signature,
            transaction: r.transaction,
            registry,
            mandate: m,
            params,
            latestMandate: serializable(post.mandate),
            lookupTable: serializable(await account(table.key.toBase58())),
          });
        }
      }
      return r;
    }

    async function close(m: MandateView) {
      const before = m.accounting;
      for (const i of SOURCE_INDICES) {
        const s = registry.sources[i],
          src = deriveAta(m.address, s.mint),
          dest = deriveAta(m.owner, s.mint);
        const balances = await read([src, dest]);
        const expected = balances.reduce(
          (n, a) => n + Buffer.from(a!.data).readBigUInt64LE(64),
          0n,
        );
        await submit(
          "recover-" + m.terms.mode + "-" + i,
          owner,
          [],
          buildRecoverInstruction(registry, m, i, true),
        );
        const [vault, destination] = await read([src, dest]);
        assert.equal(vault, null);
        assert.equal(
          Buffer.from(destination!.data).readBigUInt64LE(64),
          expected,
        );
      }
      assert.deepEqual((await state(m.address)).accounting, before);
    }

    if (gateSelftest) {
      const config = {
        registry,
        planner: plannerId,
        genesisHash: DEVNET_GENESIS_HASH,
      } as const;
      for (const payee of [ownerId, recipient]) {
        const results = await measureSetup(rpc, config, ownerId, payee);
        assert.deepEqual(
          results.map((r) => r.scenario),
          ["patient", "complete_only", "protected"],
        );
        assert(
          results.every(
            (r) =>
              r.bytes === (payee === ownerId ? 901 : 933) &&
              r.requiredSignatures === 1,
          ),
        );
        assert.equal(results[0].debitLamports, results[1].debitLamports);
        assert(
          BigInt(results[0].debitLamports) > BigInt(results[2].debitLamports),
        );
        assert.equal(results[2].vaultCredits[0], "0");
      }
    }
    const defaultCaps: [string, string, string] = [
      "500000000",
      "500000000",
      "500000000",
    ];
    let patient = await setup(
      "patient",
      "01".repeat(16),
      pricing?.templates.patient ?? defaultCaps,
    );
    if (gateSelftest) {
      const completeOnly = await setup(
        "complete_only",
        "02".repeat(16),
        pricing?.templates.completeOnly ?? defaultCaps,
      );
      const prefix = await setup(
        "patient",
        "03".repeat(16),
        pricing?.templates.prefix ?? defaultCaps,
        "40000000",
        "1000000",
      );
      const signatures = rows
        .slice(-3)
        .map((r) => z.string().parse(r.signature));
      const gatePayer = Keypair.generate();
      const funding = await submit(
        "fund-dedicated-gate-payer",
        owner,
        [],
        SystemProgram.transfer({
          fromPubkey: owner.publicKey,
          toPubkey: gatePayer.publicKey,
          lamports: rehearsal?.transfer ?? 2000000n,
        }),
      );
      let measured:
        | Awaited<ReturnType<NonNullable<typeof rehearsal>["afterRecovery"]>>
        | undefined;
      const report = await testGates({
        legs: pricing?.legs,
        registry,
        table,
        planner,
        relayer: gatePayer,
        fundingSignature: funding.signature,
        policies: { patient, completeOnly, prefix },
        genesis,
        url,
        tmp,
        client: rpc,
        signatures,
        async afterProbes() {
          const locked = await rehearsal?.portfolio();
          const active = await state(patient.address);
          await submit(
            "cancel-gate-patient",
            owner,
            [],
            buildCancelInstruction(active),
          );
          for (const m of [patient, completeOnly, prefix])
            await close(await state(m.address));
          if (rehearsal && locked)
            measured = await rehearsal.afterRecovery(
              gatePayer.publicKey.toBase58(),
              locked,
            );
          const { exercise } = await import("../cli-loopback");
          const client = await exercise({ ...h, relayer: gatePayer }, true);
          return client.rows
            .filter((r) => r.payer === "relayer")
            .map((r) => r.signature);
        },
      });
      if (rehearsal) {
        assert(measured);
        compareProbes(rehearsal.prices, report.rows);
        const payer = await rpc.getAccount(gatePayer.publicKey.toBase58(), {
          commitment: "finalized",
        });
        assert(payer && BigInt(payer.lamports) === rehearsal.walletRent);
      }
      console.log(
        JSON.stringify(
          {
            scope: launchCopy
              ? "Isolated validator with copied public market accounts, synthetic inventory and rebased lookup activation. No devnet execution."
              : "Isolated loopback transaction and journal self-test. Synthetic accounts. No devnet execution.",
            launch: launchCopy
              ? {
                  slot: launchCopy.slot,
                  sha256: launchCopy.sha256,
                  measured,
                  market: rehearsal?.market,
                  rent: rehearsal?.rent,
                  remainingAfterCli: rehearsal?.walletRent.toString(),
                }
              : undefined,
            genesis,
            validatorSha256: h.validatorSha256,
            localProgramSha256: programHash,
            devnetCpmmSha256: cpmmHash,
            observedAt: new Date().toISOString(),
            ...report,
          },
          null,
          2,
        ),
      );
      return;
    }
    const p = await trade(
      "patient-partial",
      patient,
      "partial",
      [leg(0, "100000000")],
      table,
    );
    assert.equal(p.record?.raisedAfter, "99748010");
    patient = await state(patient.address);
    assert.equal(
      (
        await trade(
          "fresh-stale-sequence",
          patient,
          "partial",
          [leg(0, "10000000")],
          table,
          "6110",
          "0",
        )
      ).swaps,
      0,
    );
    const short = await trade(
      "complete-shortfall",
      patient,
      "complete",
      [leg(1, "10000000"), leg(2, "20000000")],
      table,
      "6128",
    );
    assert.equal(short.swaps, 2);
    const slipped = await trade(
      "second-dex-failure",
      patient,
      "partial",
      [leg(1, "10000000"), leg(2, "20000000", "18446744073709551615")],
      table,
      "6005",
    );
    assert.equal(slipped.swaps, 1);
    assert(
      slipped.logs.some((l) =>
        l.startsWith("Program " + CPMM_PROGRAM + " failed"),
      ),
    );
    await submit("cancel", owner, [], buildCancelInstruction(patient));
    const cancelled = await state(patient.address);
    assert.equal(cancelled.accounting.lifecycle, "cancelled");
    assert.equal(cancelled.accounting.raised, "99748010");
    await close(cancelled);
    let complete = await setup("complete_only", "02".repeat(16), [
      "400000000",
      "500000000",
      "500000000",
    ]);
    const mode = await trade(
      "partial-mode-rejected",
      complete,
      "partial",
      [leg(0, "50000000")],
      table,
      "6113",
    );
    assert(
      !mode.logs.some((l) =>
        l.startsWith("Program " + CPMM_PROGRAM + " invoke"),
      ),
    );
    const done = await trade(
      "complete-three",
      complete,
      "complete",
      [leg(0, "300000000"), leg(1, "300000000"), leg(2, "160000000")],
      table,
    );
    assert.equal(done.swaps, 3);
    complete = await state(complete.address);
    assert.equal(complete.accounting.lifecycle, "completed");
    assert.equal(
      Buffer.from((await account(complete.recipientAta)).data).readBigUInt64LE(
        64,
      ),
      99748010n + BigInt(complete.accounting.raised),
    );
    await close(complete);
    // Reuse previously traded pools at asymmetric reserves with accrued fees.
    let prefix = await setup(
      "patient",
      "03".repeat(16),
      ["100000000", "200000000", "340000000"],
      "40000000",
      "1000000",
    );
    const two = await trade(
      "patient-two",
      prefix,
      "partial",
      [leg(1, "10000001"), leg(2, "10000001")],
      table,
    );
    assert.equal(two.swaps, 2);
    prefix = await state(prefix.address);
    const early = await trade(
      "complete-prefix",
      prefix,
      "complete",
      [leg(0, "21500000"), leg(1, "5000000")],
      table,
    );
    assert.equal(early.swaps, 1);
    prefix = await state(prefix.address);
    assert.equal(prefix.accounting.lifecycle, "completed");
    await close(prefix);
    const report = {
      scope:
        "Isolated loopback validator only. Synthetic genesis accounts, ephemeral test keys and pinned program binaries. No devnet transaction.",
      genesis,
      validatorSha256: h.validatorSha256,
      localProgramSha256: programHash,
      devnetCpmmSha256: cpmmHash,
      observedAt: new Date().toISOString(),
      rows,
    };
    console.log(JSON.stringify(exportSdk ? receipts : report, null, 2));
  },
);
