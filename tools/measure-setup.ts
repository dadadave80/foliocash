/** Unsigned setup size and token effects. No key files, submissions or worker. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  CreateMandateParamsSchema,
  CREATE_COMPUTE_LIMIT,
  DEVNET_GENESIS_HASH,
  SOURCE_INDICES,
  SYSTEM_PROGRAM,
  type AccountRead,
  type DevnetConfig,
} from "@foliocash/contracts";
import {
  deriveAta,
  DevnetRpc,
  MAX_TRANSACTION_BYTES,
  validateTokenAccount,
  verifyMandateAccount,
} from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { addressOf, compose } from "../apps/web/lib/owner/orders";
import { checkRecipientAccount } from "../apps/web/lib/owner/recipient";
import {
  CLOCK,
  clock,
  feeFor,
  nativeBalance,
  rent,
} from "../apps/worker/src/chain";
import { assertOwner } from "../apps/worker/src/grants";
import { checkLaunch } from "../apps/worker/src/launch";
import {
  InputSchema,
  checkOperatorPins,
  launchInputSha256,
} from "./bootstrap/input";

const cases = ["patient", "complete_only", "protected"] as const;
const contents = (a: AccountRead | null) =>
  a && { ...a, contextSlot: undefined };
export async function measureSetup(
  rpc: DevnetRpc,
  config: DevnetConfig,
  owner: string,
  recipient = owner,
) {
  await rpc.assertDevnet();
  const chainClock = await rpc.getAccount(CLOCK, { commitment: "confirmed" });
  assert(chainClock);
  const now = BigInt(clock(chainClock, chainClock.contextSlot));
  const r = config.registry;
  if (recipient !== owner)
    await checkRecipientAccount(rpc, recipient, chainClock.contextSlot);
  const [recordRent, ataRent] = await Promise.all([
    rent(rpc, 388),
    rent(rpc, 165),
  ]);
  const measurements = [];
  for (const scenario of cases) {
    const protect = scenario === "protected";
    // Fixed stress-test terms. This command does not obtain a market quote.
    const params = CreateMandateParamsSchema.parse({
      owner,
      recipient,
      planner: config.planner,
      nonceHex: randomBytes(16).toString("hex"),
      terms: {
        mode: scenario === "complete_only" ? "complete_only" : "patient",
        target: protect ? "650000000" : "750000000",
        surplus: protect ? "6500000" : "7500000",
        expiresAtUnixSeconds: String(now + 3600n),
        caps: protect
          ? ["0", "450000000", "500000000"]
          : ["500000000", "500000000", "500000000"],
        floors: SOURCE_INDICES.map((i) =>
          protect && i === 0
            ? { num: "0", den: "1" }
            : { num: "19", den: "20" },
        ),
      },
    });
    const action = {
      kind: "create" as const,
      params,
      config,
      lookupTableAddress: null,
    };
    const mandate = addressOf(action);
    const addresses = [
      owner,
      mandate,
      deriveAta(recipient, r.settlementMint),
      ...r.sources.map((s) => deriveAta(owner, s.mint)),
      ...r.sources.map((s) => deriveAta(mandate, s.mint)),
    ];
    const before = await rpc.getMultipleAccounts(addresses, {
      commitment: "confirmed",
      minContextSlot: chainClock.contextSlot,
    });
    assert(
      before.accounts.length === addresses.length &&
        !before.accounts[1] &&
        before.accounts.slice(6).every((a) => a === null),
    );
    const validity = await rpc.getLatestBlockhash({
      commitment: "confirmed",
      minContextSlot: before.contextSlot,
    });
    const tx = await compose(rpc, action, validity.blockhash);
    const bytes = tx.serialize();
    assert(
      tx.message.version === 0 &&
        tx.signatures.length === 1 &&
        tx.signatures[0].every((b) => b === 0) &&
        bytes.length <= MAX_TRANSACTION_BYTES &&
        !tx.message.addressTableLookups.length,
    );
    const fee = await feeFor(rpc, tx.message.serialize());
    const sim = await rpc.simulate(bytes, {
      sigVerify: false,
      accounts: addresses,
      minContextSlot: validity.contextSlot,
    });
    const post = sim.accounts;
    assert(
      sim.err === null &&
        post?.[1] &&
        post.length === addresses.length &&
        sim.unitsConsumed &&
        BigInt(sim.unitsConsumed) > 0n &&
        BigInt(sim.unitsConsumed) <= BigInt(CREATE_COMPUTE_LIMIT),
    );
    const created = verifyMandateAccount(post[1], mandate, r);
    assert.equal(post[1].lamports, String(recordRent));
    const { accounting, terms, nonceHex, planner } = created;
    assert.deepEqual(
      {
        owner: created.owner,
        recipient: created.recipient,
        terms,
        nonceHex,
        planner,
      },
      params,
    );
    assert.deepEqual(accounting, {
      sequence: "0",
      raised: "0",
      lifecycle: "active",
      spent: ["0", "0", "0"],
    });
    function balance(
      account: AccountRead | null,
      authority: string,
      mint: string,
    ) {
      assert(account);
      return BigInt(
        validateTokenAccount(account, {
          mint,
          authority,
          address: deriveAta(authority, mint),
        }).amount,
      );
    }
    const existing = before.accounts[2]
      ? balance(before.accounts[2], recipient, r.settlementMint)
      : 0n;
    assert.equal(balance(post[2], recipient, r.settlementMint), existing);
    assert.equal(
      post[2]?.lamports,
      before.accounts[2]?.lamports ?? String(ataRent),
    );
    for (const i of SOURCE_INDICES) {
      const cap = BigInt(terms.caps[i]),
        mint = r.sources[i].mint;
      const start = balance(before.accounts[3 + i], owner, mint);
      assert(start > 0n && start - balance(post[3 + i], owner, mint) === cap);
      assert.equal(post[3 + i]?.lamports, before.accounts[3 + i]?.lamports);
      if (cap === 0n) {
        assert.deepEqual(
          contents(before.accounts[3 + i]),
          contents(post[3 + i]),
        );
        // Simulation can materialize a missing writable key as the runtime's
        // empty system account. The real account reads must still return null.
        const untouched = post[6 + i];
        assert(
          untouched === null ||
            (untouched.address === addresses[6 + i] &&
              untouched.owner === SYSTEM_PROGRAM &&
              !untouched.executable &&
              untouched.data.length === 0 &&
              untouched.lamports === "0"),
        );
      } else {
        assert.equal(balance(post[6 + i], mandate, mint), cap);
        assert.equal(post[6 + i]?.lamports, String(ataRent));
      }
    }
    const debit =
      BigInt(nativeBalance(before.accounts[0], owner)) -
      BigInt(nativeBalance(post[0], owner));
    const deposits =
      recordRent +
      ataRent *
        (BigInt(terms.caps.filter((n) => n !== "0").length) +
          (before.accounts[2] ? 0n : 1n));
    assert.equal(debit, deposits + fee);
    const after = await rpc.getMultipleAccounts(addresses, {
      commitment: "confirmed",
      minContextSlot: sim.contextSlot,
    });
    assert.deepEqual(
      before.accounts.map(contents),
      after.accounts.map(contents),
    );
    measurements.push({
      scenario,
      terms,
      slot: sim.contextSlot,
      checkedUnchangedAt: after.contextSlot,
      version: 0,
      bytes: bytes.length,
      requiredSignatures: tx.signatures.length,
      staticAccounts: tx.message.staticAccountKeys.length,
      lookupTables: 0,
      computeLimit: CREATE_COMPUTE_LIMIT,
      units: sim.unitsConsumed,
      feeLamports: String(fee),
      recordDepositLamports: post[1].lamports,
      payoutDepositLamports: before.accounts[2] ? "0" : post[2]!.lamports,
      vaultDepositsLamports: SOURCE_INDICES.map(
        (i) => post[6 + i]?.lamports ?? "0",
      ),
      depositLamports: String(deposits),
      debitLamports: String(debit),
      payoutCreated: !before.accounts[2],
      payoutDelta: "0",
      vaultCredits: terms.caps,
      raised: accounting.raised,
    });
  }
  return measurements;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--") args.shift();
    assert(!args.length || (args.length === 2 && args[0] === "--recipient"));
    const input = InputSchema.parse(
      await Bun.file("config/launch-input.json").json(),
    );
    checkOperatorPins(input, process.env);
    const launch = await readLaunch(process.env, process.cwd());
    assert.equal(launch.report.inputHash, launchInputSha256(input));
    const owner = input.testReserveOwner,
      recipient = args[1] ?? owner;
    assertOwner(owner, launch.config.registry, launch.budget);
    assertOwner(recipient, launch.config.registry, launch.budget);
    const rpc = new DevnetRpc(process.env.SOLANA_RPC_URL ?? "");
    await checkLaunch(rpc, launch);
    const measurements = await measureSetup(
      rpc,
      launch.config,
      owner,
      recipient,
    );
    console.log(
      JSON.stringify(
        {
          scope:
            "Unsigned devnet setup simulation. Wallet prompts and finalization unmeasured.",
          genesisHash: DEVNET_GENESIS_HASH,
          registryHash: launch.config.registry.registryHash,
          owner,
          recipient,
          signed: false,
          submitted: false,
          measurements,
          checkedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  } catch {
    console.error(
      "Setup measurement blocked. Check devnet access, launch pins, test reserve and simulated account effects.",
    );
    process.exitCode = 1;
  }
}
