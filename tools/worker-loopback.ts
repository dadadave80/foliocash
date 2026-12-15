/**
 * Local-validator integration only. Never loads runtime configuration or key files.
 * Synthetic reference observations are confined to this isolated test.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import {
  withLocalValidator,
  connectLocalValidator,
  type LocalValidator,
} from "./program-tests/loopback";
import {
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  LaunchBudgetSchema,
  MAX_EXECUTION_ATTEMPTS,
  STARTER_AMOUNTS,
  SOURCE_INDICES,
  type CreateMandateParams,
} from "@foliocash/contracts";
import {
  deriveMandateAddress,
  buildCreateAndFundInstruction,
  buildCancelInstruction,
  buildRecoverInstruction,
  verifyDeployment,
} from "@foliocash/sdk";
import { loadSnapshot } from "@foliocash/planner";
import { series } from "../packages/planner/tests/references";
import { resources } from "./bootstrap/funding";
import { Jobs } from "../apps/worker/src/jobs";
import { signingPosition } from "../apps/worker/src/attempt-ledger";
import { deploymentId } from "../apps/worker/src/db";
import { attemptStore } from "../apps/worker/src/attempt-store";
import { reserveGrant, prepareGrant } from "../apps/worker/src/grants";
import { prepareAttempt } from "../apps/worker/src/relayer";
import { reconcile } from "../apps/worker/src/reconcile";
import {
  mandateState,
  nativeBalance,
  readPortfolio,
  scanMandates,
} from "../apps/worker/src/chain";
const address = () => Keypair.generate().publicKey.toBase58();
const ledger = "grant-crash-test.sqlite";
async function child(path: string, action: string) {
  const { url, genesis, config, budget, id } = await Bun.file(
    join(path, "test.json"),
  ).json();
  const rpc = await connectLocalValidator(url, genesis);
  const r = await verifyDeployment(rpc, DevnetConfigSchema.parse(config));
  const jobs = new Jobs(join(path, ledger), LaunchBudgetSchema.parse(budget));
  try {
    if (action === "drop") {
      const send = rpc.send.bind(rpc);
      rpc.send = async (bytes) => {
        const stored = jobs.get(id);
        assert.deepEqual(stored.bytes, bytes);
        assert.equal(stored.progress.stage, "submitted");
        await send(bytes);
        process.exit(73); // Hard stop before the caller handles the response.
      };
      await reconcile(jobs, rpc, r, id);
      throw Error("Did not reach the crash point");
    }
    assert.equal(action, "observe");
    rpc.send = async () => {
      throw Error("Recovery must only read the previous signature");
    };
    for (let i = 0; i < 100; i++) {
      const result = await reconcile(jobs, rpc, r, id, false);
      if (result.progress.stage === "finalized") return;
      assert.notEqual(result.progress.stage, "failed");
      await Bun.sleep(400);
    }
    throw Error("Local validator did not finalize the original transaction");
  } finally {
    jobs.close();
  }
}
export const labInputs = {
  ownerSourceAmount: 0n,
  ownerLamports: 0n,
  treasurySourceAmount: 25_000_000_000n,
  treasuryLamports: 5_000_000_000n,
  freezeTable: true,
};
export async function launchLab(h: LocalValidator) {
  const { registry: r, plannerId, rpc, treasury, relayer } = h;
  const costs = await resources(rpc);
  const grant =
    BigInt(costs.grantLamports) + BigInt(costs.grantFeeAndRentLamports);
  const budget = LaunchBudgetSchema.parse({
    version: 1,
    genesisHash: DEVNET_GENESIS_HASH,
    registryHash: r.registryHash,
    planner: plannerId,
    grantTreasury: treasury.publicKey.toBase58(),
    relayer: relayer.publicKey.toBase58(),
    bootstrapAuthority: h.bootstrap.publicKey.toBase58(),
    mintAuthority: address(),
    liquidityAuthority: address(),
    upgradeAuthority: address(),
    claimLimit: "50",
    sourceAmounts: STARTER_AMOUNTS,
    sourceBudgets: STARTER_AMOUNTS.map((a) => String(50n * BigInt(a))),
    lifecycleLamports: costs.lifecycleLamports,
    grantLamports: costs.grantLamports,
    grantFeeAndRentLamports: costs.grantFeeAndRentLamports,
    grantBudgetLamports: String(50n * grant),
    maxAttemptFeeLamports: "10000",
    relayerBudgetLamports: "5000000",
  });
  const config = {
    registry: r,
    planner: plannerId,
    genesisHash: DEVNET_GENESIS_HASH,
  } as const;
  await verifyDeployment(rpc, config);
  return { config, budget };
}
// Exercise the same exclusive markers inside the disposable loopback directory.
export function labSigning(tmp: string) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  return (jobs: Jobs, mode: "initialize" | "resume") =>
    jobs.connectAttempts(
      attemptStore({ FOLIOCASH_BACKUP_DIR: tmp }, deploymentId(jobs.budget)),
      key,
      mode,
    );
}
export async function workerLoopback() {
  return withLocalValidator(labInputs, async (h) => {
    const { registry: r, ownerId, plannerId, rpc, treasury, owner } = h;
    const { config, budget } = await launchLab(h);
    const balance = async (minContextSlot?: string) =>
      nativeBalance(
        await rpc.getAccount(budget.relayer, {
          commitment: "finalized",
          minContextSlot,
        }),
        budget.relayer,
      );
    const opening = await balance();
    const file = join(h.tmp, ledger);
    let db = new Jobs(file, budget, "initialize");
    const connect = labSigning(h.tmp);
    await connect(db, "initialize");
    const principal = { owner: ownerId, userHash: "0".repeat(64) };
    const restart = async (id: string) => {
      const previous = db.get(id);
      assert.equal(previous.progress.stage, "prepared");
      db.close();
      const data = { url: h.url, genesis: h.genesis, config, budget, id };
      writeFileSync(join(h.tmp, "test.json"), JSON.stringify(data), {
        mode: 0o600,
      });
      for (const mode of ["drop", "observe"]) {
        const worker = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            import.meta.path,
            "--child",
            h.tmp,
            mode,
          ],
          {
            env: { PATH: process.env.PATH },
            stdout: "inherit",
            stderr: "inherit",
          },
        );
        assert.equal(await worker.exited, mode === "drop" ? 73 : 0);
      }
      db = new Jobs(file, budget);
      await connect(db, "resume");
      const current = db.get(id);
      assert.equal(current.progress.stage, "finalized");
      assert.deepEqual(current.bytes, previous.bytes);
      return current;
    };
    try {
      const first = await readPortfolio(rpc, r, ownerId);
      assert.equal(first.nativeLamports, "0");
      assert.deepEqual(first.balances, ["0", "0", "0"]);
      const allocated = await reserveGrant(db, rpc, r, principal);
      db.close();
      db = new Jobs(file, budget);
      await connect(db, "resume");
      assert.equal(
        (await reserveGrant(db, rpc, r, principal)).id,
        allocated.id,
      );
      const signed = await prepareGrant(db, rpc, r, treasury, allocated.id);
      console.log("LOCAL signed grant", signed.bytes?.length, "bytes");
      const starter = await restart(allocated.id);
      assert.equal(signingPosition(db).high, 0);
      assert.equal(await balance(), opening);
      assert.equal((await reserveGrant(db, rpc, r, principal)).id, starter.id);
      assert.equal(db.usage("grant").count, 1n);
      const funded = await readPortfolio(rpc, r, ownerId);
      assert.equal(funded.nativeLamports, budget.grantLamports);
      assert.equal(funded.settlement, "0");
      assert.deepEqual(funded.balances, STARTER_AMOUNTS);
      console.log(
        "LOCAL finalized grant replayed from original persisted identity",
      );
      const attempts = [];
      let beforeSetup: readonly string[] = funded.balances;
      for (const mode of ["patient", "complete_only"] as const) {
        const patient = mode === "patient";
        const intent: CreateMandateParams = {
          owner: ownerId,
          recipient: ownerId,
          planner: plannerId,
          nonceHex: crypto.randomUUID().replaceAll("-", ""),
          terms: {
            mode,
            target: patient ? "750000000" : "700000000",
            surplus: "7500000",
            expiresAtUnixSeconds: String(BigInt(funded.unixTimestamp) + 3600n),
            caps: patient
              ? ["100000000", "0", "0"]
              : ["300000000", "300000000", "300000000"],
            floors: patient
              ? [
                  { num: "9", den: "10" },
                  { num: "0", den: "1" },
                  { num: "0", den: "1" },
                ]
              : [
                  { num: "9", den: "10" },
                  { num: "9", den: "10" },
                  { num: "9", den: "10" },
                ],
          },
        };
        const mandateAddress = deriveMandateAddress(
          r.programAddress,
          ownerId,
          intent.nonceHex,
        );
        await h.submit(
          "create-" + mode,
          owner,
          [],
          buildCreateAndFundInstruction(r, intent),
        );
        const discovery = await scanMandates(rpc, r, "planner", plannerId);
        const m = discovery.mandates.find((x) => x.address === mandateAddress);
        assert(m && m.accounting.raised === "0");
        const references = series(
          r.sources.map((s) => s.mint),
          undefined,
          Date.now(),
        );
        const market = await loadSnapshot({
          rpc,
          registry: r,
          mandateAddress,
          references,
        });
        const prepared = await prepareAttempt(db, rpc, market, h);
        assert(prepared?.bytes, "Expected qualifying attempt");
        const before = await readPortfolio(rpc, r, ownerId);
        const result = await restart(prepared.id);
        const receipt = result.receipt;
        assert(receipt);
        assert.equal(receipt.kind, patient ? "partial" : "complete");
        assert.equal(receipt.legs.length, patient ? 1 : 3);
        const after = await readPortfolio(rpc, r, ownerId);
        assert.equal(
          BigInt(after.settlement) - BigInt(before.settlement),
          BigInt(receipt.raisedAfter),
        );
        const state = await h.state(mandateAddress);
        assert.equal(state.accounting.raised, receipt.raisedAfter);
        assert.equal(state.accounting.sequence, "1");
        assert.equal(
          state.accounting.lifecycle,
          patient ? "active" : "completed",
        );
        assert.equal(db.attempts(mandateAddress).length, 1);
        assert.equal(db.pending().length, 0);
        console.log(
          "LOCAL finalized",
          mode,
          receipt.legs.length,
          "legs",
          receipt.raisedAfter,
          "minor units",
        );
        const usage = db.usage("attempt");
        const position = signingPosition(db).high;
        const relayerAfter = await balance(receipt.slot);
        assert.equal(position, attempts.length + 1);
        assert.equal(usage.signedOrReserved, BigInt(position));
        assert.equal(usage.signed, BigInt(position));
        assert.equal(usage.held, 0n);
        assert.equal(result.charge, "10000");
        assert.equal(BigInt(opening) - BigInt(relayerAfter), usage.total);
        attempts.push({
          mode,
          bytes: prepared.bytes.length,
          receipt,
          position,
          relayerAfter,
          feeLamports: result.charge,
        });
        db.close();
        if (patient)
          await h.submit(
            "cancel-without-worker",
            owner,
            [],
            buildCancelInstruction(state),
          );
        const terminal = await h.state(mandateAddress);
        for (const i of SOURCE_INDICES) {
          if (intent.terms.caps[i] !== "0")
            await h.submit(
              "recover-" + mode + "-" + i,
              owner,
              [],
              buildRecoverInstruction(r, terminal, i, true),
            );
        }
        const recovered = await mandateState(rpc, r, mandateAddress);
        assert.deepEqual(recovered?.vaults, [null, null, null]);
        const final = await readPortfolio(rpc, r, ownerId);
        for (const i of SOURCE_INDICES)
          assert.equal(
            BigInt(final.balances[i]),
            BigInt(beforeSetup[i]) - BigInt(state.accounting.spent[i]),
          );
        beforeSetup = final.balances;
        db = new Jobs(file, budget);
        await connect(db, "resume");
      }
      const report = {
        scope:
          "Isolated loopback validator, synthetic genesis and references. No live grant, wallet UX or devnet claim.",
        checkedAt: new Date().toISOString(),
        genesis: h.genesis,
        programHash: h.programHash,
        cpmmHash: h.cpmmHash,
        relayer: {
          opening,
          limit: String(MAX_EXECUTION_ATTEMPTS),
          budgetLamports: budget.relayerBudgetLamports,
          perAttemptLamports: budget.maxAttemptFeeLamports,
        },
        starter: {
          progress: starter.progress,
          bytes: starter.bytes?.length,
          amounts: funded.balances,
          settlement: funded.settlement,
          native: funded.nativeLamports,
        },
        attempts,
        recoveredVaults: 4,
        workerRestart: {
          hardStopsAfterSend: 3,
          finalizedFromPersistedIdentities: 3,
        },
        ownerTransactions: h.rows,
      };
      if (process.argv.includes("--record"))
        await Bun.write(
          "artifacts/worker-local.json",
          JSON.stringify(report, null, 2) + "\n",
        );
      console.log("LOCAL worker restart and owner recovery verified.");
      return report;
    } finally {
      db.close();
    }
  });
}
if (import.meta.main) {
  if (process.argv[2] === "--child")
    await child(process.argv[3], process.argv[4]);
  else await workerLoopback();
}
