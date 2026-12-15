/** Exercise the guarded execution runner against the isolated validator only. */
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Keypair } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, type SourceIndex } from "@foliocash/contracts";
import { verifySignedTransaction, type DevnetRpc } from "@foliocash/sdk";
import { cases, campaignHash, GateInput, options } from "./gate-input";
import { checkCreation } from "./gate-evidence";
import { GateJournal } from "./gate-journal";
import { checkPayerHistory } from "./gate-history";
import { runCase, type Campaign } from "./gate-runner";

const leg = (
  sourceIndex: SourceIndex,
  amountIn: string,
  minOut = String((BigInt(amountIn) * 9n) / 10n),
) => ({ sourceIndex, amountIn, minOut });
type Fixture = Pick<Campaign, "registry" | "table" | "policies"> & {
  legs?: GateInput["legs"];
  genesis: string;
  url: string;
  tmp: string;
  planner: Keypair;
  relayer: Keypair;
  fundingSignature: string;
  signatures: string[];
  afterProbes: () => Promise<string[]>;
  client: DevnetRpc;
};

export async function testGates(f: Fixture) {
  const { genesis, client, url, table, registry, policies, planner, relayer } =
    f;
  const request = client.request.bind(client);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const input = GateInput.parse({
    version: 1,
    genesisHash: DEVNET_GENESIS_HASH,
    registryHash: registry.registryHash,
    programAddress: registry.programAddress,
    owner: policies.patient.owner,
    planner: planner.publicKey.toBase58(),
    relayer: relayer.publicKey.toBase58(),
    fundingSignature: f.fundingSignature,
    budgetLamports: "80000",
    maxFeeLamports: "10000",
    mandates: {
      patient: { address: policies.patient.address, creation: f.signatures[0] },
      completeOnly: {
        address: policies.completeOnly.address,
        creation: f.signatures[1],
      },
      prefix: { address: policies.prefix.address, creation: f.signatures[2] },
    },
    legs: f.legs ?? {
      patientOne: [leg(0, "100000000")],
      completeShortfall: [leg(1, "10000000"), leg(2, "20000000")],
      laterFailure: [
        leg(1, "10000000"),
        leg(2, "20000000", "18446744073709551615"),
      ],
      modeRejected: [leg(0, "50000000")],
      completeThree: [
        leg(0, "300000000"),
        leg(1, "300000000"),
        leg(2, "160000000"),
      ],
      patientTwo: [leg(1, "10000001"), leg(2, "10000001")],
      completePrefix: [leg(0, "21500000"), leg(1, "5000000")],
    },
  });
  const assertLocal = async () => {
    assert(genesis && genesis !== DEVNET_GENESIS_HASH);
    assert.equal(await request("getGenesisHash"), genesis);
  };
  let dropped = false;
  let interrupted = false;
  const send = async (bytes: Uint8Array, guard?: () => undefined) => {
    await assertLocal();
    const expected = await verifySignedTransaction(bytes);
    const sent = await client.send(bytes, guard);
    assert.equal(sent, expected);
    // Acknowledgement loss must be reconciled from the exact persisted identity.
    if (!dropped) {
      dropped = true;
      throw Error("Test-only dropped acknowledgement");
    }
    return expected;
  };
  const rpc: Campaign["rpc"] = {
    assertDevnet: assertLocal,
    async request(method, params) {
      if (method === "getTransaction" && dropped && !interrupted) {
        interrupted = true;
        throw Error("Test-only history interruption");
      }
      return request(method, params);
    },

    send,
    getAccount: client.getAccount.bind(client),
    getMultipleAccounts: client.getMultipleAccounts.bind(client),
    getLatestBlockhash: client.getLatestBlockhash.bind(client),
    getSignatureStatus: client.getSignatureStatus.bind(client),
    simulate: client.simulate.bind(client),
    sendStaleSequenceProbe: client.sendStaleSequenceProbe.bind(client),
  };
  const setup = [];
  async function waitFinal(signature: string) {
    for (let i = 0; i < 190; i++) {
      if (
        (await client.getSignatureStatus(signature))?.confirmationStatus ===
        "finalized"
      )
        return;
      await Bun.sleep(250);
    }
    assert.fail("Local fixture transaction did not finalize");
  }
  await waitFinal(f.fundingSignature);
  const funding = await client.getSignatureStatus(f.fundingSignature);
  assert(funding?.confirmationStatus === "finalized" && funding.err === null);
  const funded = await client.getAccount(input.relayer, {
    commitment: "finalized",
    minContextSlot: funding.slot,
  });
  assert(funded);
  const opening = {
    slot: funding.slot,
    credit: funded.lamports,
    retained: String(
      await request("getMinimumBalanceForRentExemption", [
        0,
        { commitment: "confirmed" },
      ]),
    ),
  };
  for (const key of ["patient", "completeOnly", "prefix"] as const)
    setup.push(
      await checkCreation(
        rpc,
        registry,
        policies[key],
        input.mandates[key].creation,
      ),
    );
  const path = join(f.tmp, "selftest.sqlite");
  const settings = options([
    "--case",
    "batch-gates",
    "--apply",
    "--approval-sha256",
    campaignHash(input),
    "--submit-negative-probes",
    "--budget-lamports",
    "80000",
  ]);
  const base = {
    opening,
    input,
    registry,
    table,
    policies,
    rpcUrl: url,
    rpc,
    markerDirectory: join(f.tmp, "gate-signing"),
  };
  const readKey = async (role: "planner" | "payer") =>
    role === "planner" ? planner : relayer;
  const first = new GateJournal(path, input, true);
  let pending = "";
  try {
    await assert.rejects(
      runCase({ ...base, journal: first, settings, readKey }, cases[0]),
      /Transaction history unavailable/,
    );
    const saved = first.get(cases[0]);
    assert(saved && saved.stage === "unknown" && first.reserved() === 10000n);
    pending = saved.signature;
  } finally {
    first.close();
  }
  await waitFinal(pending);
  const rows = [];
  for (const c of cases) {
    // Reopen between each signed operation to exercise restart and fee accounting.
    const journal = new GateJournal(path, input, true);
    try {
      const session = { ...base, journal, settings, readKey };
      if (c.name === "patientOne") {
        const changed = structuredClone(input);
        changed.legs.patientOne[0].amountIn = "100000001";
        await assert.rejects(
          runCase({ ...session, input: changed }, c),
          /signed gate input changed/,
        );
        session.settings = options(["--case", "batch-gates"]);
        session.readKey = async () => {
          throw Error("Unexpected attempt to re-sign an unresolved probe");
        };
      }
      const result = await runCase(session, c);
      if (c.name === "patientOne") assert.equal(result.signature, pending);
      if (c.name === "stale") {
        // The old sequence rejection paid a fee but left the policy unchanged.
        // Reopening a backup without that row must block another signature.
        const stale = new GateJournal(join(f.tmp, "stale.sqlite"), input, true);
        try {
          const previous = journal.get(cases[0])!;
          const { post, stage, ...attempt } = previous;
          assert(post && stage === "verified");
          stale.prepare(cases[0], attempt, settings.budget);
          stale.landed(attempt.signature, post.slot, attempt.fee, null);
          stale.verified(attempt.signature, post, rows[0]);
          let signerRead = false;
          for (const maskBalance of [false, true])
            await assert.rejects(
              runCase(
                {
                  ...session,
                  journal: stale,
                  // Repeat with an apparently matching stale balance. The
                  // separate finalized history check must catch that too.
                  rpc: maskBalance
                    ? {
                        ...session.rpc,
                        getAccount: async (address, opts) => {
                          const a = await session.rpc.getAccount(address, opts);
                          return a && address === input.relayer
                            ? {
                                ...a,
                                lamports: String(BigInt(a.lamports) + 10000n),
                              }
                            : a;
                        },
                      }
                    : session.rpc,
                  readKey: async () => {
                    signerRead = true;
                    throw new Error("Stale journal reached signing");
                  },
                },
                c,
              ),
              maskBalance ? /payer history/ : /payer balance/,
            );
          assert(!signerRead && stale.reserved() === 10000n);
        } finally {
          stale.close();
        }
      }
      rows.push(result);
      assert.equal(journal.reserved(), BigInt(rows.length) * 10000n);
    } finally {
      journal.close();
    }
  }
  assert(dropped && interrupted);
  const later = await f.afterProbes();
  assert.equal(later.length, 2);
  for (const key of ["patient", "completeOnly", "prefix"] as const) {
    const final = await client.getAccount(policies[key].address, {
      commitment: "finalized",
    });
    assert(final);
    const { verifyMandateAccount } = await import("@foliocash/sdk");
    policies[key] = verifyMandateAccount(
      final,
      policies[key].address,
      registry,
    );
    assert.equal(
      policies[key].accounting.lifecycle,
      key === "patient" ? "cancelled" : "completed",
    );
  }
  const journal = new GateJournal(path, input, false);
  try {
    for (const [i, c] of cases.entries()) {
      const audit = await runCase(
        {
          ...base,
          journal,
          settings: options(["--case", "batch-gates"]),
          readKey: async () => {
            throw Error("Unexpected signer read during audit");
          },
        },
        c,
      );
      assert.deepEqual(audit, rows[i]);
    }
    await checkPayerHistory(
      rpc,
      input,
      journal.prefix(),
      null,
      rows.at(-1)!.postSlot,
      opening.slot,
      { reader: client, registry },
    );
    return {
      setup,
      rows,
      reservedLamports: String(journal.reserved()),
      readOnlyAudit: true,
      reconciledLostAcknowledgement: true,
      restartedWithUnknownOutcome: true,
      rejectedAlteredSignedIntent: true,
      rejectedStaleJournal: true,
      auditedAfterRecoveryAndCli: true,
    };
  } finally {
    journal.close();
  }
}
