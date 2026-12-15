import { expect, test } from "bun:test";
import { encodeMandate, type AccountRead } from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
  deriveAta,
  DevnetRpc,
} from "@foliocash/sdk";
import execution from "../../artifacts/devnet/execution.json";
import exits from "../../artifacts/devnet/owner-exits.json";
import { replayProbeCustody } from "../evidence/journey";
import { launchPins } from "../program-tests/launch-copy";
import { checkDemoCosts } from "../verify-cli-journey";
import { ownerExitPlan, verifyOwnerExits } from "../verify-owner-exits";

// All inputs here are public records. The RPC below has no transport and
// cannot produce a successful live readback or a signed transaction.
const {
  launch: { config, budget, report },
} = await launchPins();
const inputs = { config, budget, costs: report.costs, execution, exits };
type Inputs = typeof inputs;
const planFor = (data: Inputs) =>
  ownerExitPlan(
    data.config,
    data.budget,
    data.costs,
    data.execution,
    data.exits,
  );
const plan = planFor(inputs);

test("three probe setups charge ten ATA deposits and three mandates, then one cancellation and nine vault closures", () => {
  const { owner, effects, flows, fee, gross, cap, refund, relayerFees } = plan;
  expect(effects.size).toBe(13);
  expect(gross).toBe(11595850n);
  expect(cap).toBe(19905075n);
  expect(refund).toBe(6790275n);
  expect(gross - refund).toBe(4805575n);
  expect(fee * BigInt(effects.size)).toBe(65000n);
  expect(relayerFees).toBe(80000n);
  const aggregate = [0n, 0n, 0n];
  let net = 0n;
  for (const [i, f] of flows.entries()) {
    const payment = effects.get(f.setup.signature)!;
    expect(payment.get(owner)).toBe(i === 0 ? -4351600n : -3597125n);
    expect(payment.get(f.mandate)).toBe(1328700n);
    expect(payment.get(exits.mandates[i].mandate.recipientAta)).toBe(
      i === 0 ? 754475n : undefined,
    );
    expect(f.relayer).toBe("5ocX3RcFhvLVurFWWyDcsWrQeSstC9xjkXS67whqugmG");
    if (f.cancellation)
      expect(effects.get(f.cancellation.signature)).toEqual(
        new Map([[owner, -5000n]]),
      );
    for (const rec of f.recoveries) {
      const vault = deriveAta(
        f.mandate,
        config.registry.sources[rec.sourceIndex].mint,
      );
      expect(payment.get(vault)).toBe(754475n);
      expect(effects.get(rec.signature)).toEqual(
        new Map([
          [owner, 749475n],
          [vault, -754475n],
        ]),
      );
      aggregate[rec.sourceIndex] += BigInt(rec.returned);
    }
  }
  expect(aggregate).toEqual([1175000n, 2700000n, 2150000n]);
  for (const effect of effects.values()) {
    net -= effect.get(owner)!;
    expect([...effect.values()].reduce((a, b) => a + b, 0n)).toBe(-fee);
  }
  expect(net).toBe(gross - refund);
});

test("coherent fee inflation, rent shifts, prefunded deposits and retained vault dust fail the native map", () => {
  const { owner, fee, effects } = plan;
  for (const [sig, deltas] of effects) {
    const keys = [
      owner,
      ...[...deltas.keys()].filter((k) => k !== owner),
      config.registry.programAddress,
    ];
    const before = keys.map((key, i) =>
      i === 0
        ? 9999999n
        : (deltas.get(key) ?? 0n) < 0n
          ? -deltas.get(key)!
          : 0n,
    );
    const after = before.map((value, i) => value + (deltas.get(keys[i]) ?? 0n));
    const check = (from: bigint[], to: bigint[], charged = fee) =>
      checkDemoCosts(
        {
          preBalances: from.map(String),
          postBalances: to.map(String),
          fee: String(charged),
        },
        keys,
        deltas,
        fee,
      );
    expect(() => check(before, after)).not.toThrow();
    const hidden = after.slice();
    hidden[0]--;
    hidden[hidden.length - 1]++;
    expect(() => check(before, hidden)).toThrow("NATIVE_EFFECT");
    hidden[hidden.length - 1]--;
    expect(() => check(before, hidden, fee + 1n)).toThrow("NATIVE_LAYOUT");
    if (sig === plan.flows[0].cancellation?.signature) continue;
    const prefunded = before.slice(),
      retained = after.slice();
    prefunded[1]++;
    retained[1]++;
    expect(() => check(prefunded, retained)).toThrow("NATIVE_EFFECT");
  }
});

test("the pinned campaign rejects substitutions, chronology gaps, altered roles and one-unit accounting changes", () => {
  const edits: ((d: Inputs) => unknown)[] = [
    (d) => (d.execution.approvalSha256 = "0".repeat(64)),
    (d) => (d.execution.registryHash = "0".repeat(64)),
    (d) => (d.exits.programAddress = d.config.registry.address),
    (d) =>
      (d.execution.setup[0].signature =
        d.exits.mandates[0].recoveries[0].signature),
    (d) => d.execution.setup[1].bytes++,
    (d) => (d.execution.setup[2].slot = d.execution.setup[1].slot),
    (d) => (d.execution.setup[2].feeLamports = "5001"),
    (d) => (d.execution.rows[0].preSlot = d.execution.setup[0].slot),
    (d) => (d.execution.rows[1].params.legs[0].minOut = "1900001"),
    (d) => (d.execution.rows[2].feeLamports = "9999"),
    (d) => (d.execution.rows[5].lookupTable = false),
    (d) => (d.execution.rows[7].params.legs[1].amountIn = "500001"),
    (d) => (d.execution.reservedLamports = "80001"),
    (d) => (d.exits.mandates[0].cancellation = null),
    (d) =>
      (d.exits.mandates[0].cancellation!.slot =
        d.execution.rows.at(-1)!.postSlot),
    (d) =>
      (d.exits.mandates[2].cancellation = d.exits.mandates[0].cancellation),
    (d) => (d.exits.mandates[1].mandate.planner = d.budget.planner),
    (d) => (d.exits.mandates[1].mandate.accounting.lifecycle = "cancelled"),
    (d) => (d.exits.mandates[0].mandate.accounting.raised = "1994998"),
    (d) => (d.exits.mandates[2].mandate.accounting.spent[0] = "2025001"),
    (d) => (d.exits.mandates[1].recoveries[0].returned = "100001"),
    (d) =>
      (d.exits.mandates[0].recoveries[2].signature =
        d.execution.rows[2].signature),
    (d) =>
      (d.exits.mandates[2].recoveries[0].signature =
        d.exits.mandates[0].recoveries[0].signature),
    (d) => d.exits.mandates[1].recoveries.reverse(),
    (d) => d.exits.mandates[0].recoveries.pop(),
    (d) => (d.exits.contextSlot = d.exits.mandates[2].recoveries[1].slot),
  ];
  for (const edit of edits) {
    const copy = structuredClone(inputs);
    edit(copy);
    expect(() => planFor(copy)).toThrow();
  }
  for (const field of ["mandate", "ata", "baseFee", "lifecycleLamports"])
    expect(() =>
      planFor({
        ...inputs,
        costs: { ...(report.costs as object), [field]: "1" },
      }),
    ).toThrow("PROBE_BUDGET");
});

function offline() {
  return new DevnetRpc("https://offline.invalid", {
    fetch: async () => {
      throw Error("Unexpected external request");
    },
  });
}

test("no historical fixture can stand in for a finalized devnet registry", async () => {
  const rpc = offline();
  rpc.request = async (method) => {
    expect(method).toBe("getGenesisHash");
    return config.registry.address;
  };
  await expect(
    verifyOwnerExits(rpc, config, budget, report.costs, execution, exits),
  ).rejects.toThrow("unexpected chain");
});

test("probe custody pins a fresh terminal account, rent, closed vaults and the actual owner signature", async () => {
  const rpc = offline();
  const flow = plan.flows[0];
  const { mandate: expected } = plan.exits.mandates[0];
  const { contextSlot } = exits;
  const account: AccountRead = {
    address: expected.address,
    owner: config.registry.programAddress,
    lamports: String(plan.rent),
    data: encodeMandate(expected),
    executable: false,
    contextSlot,
  };
  let terminal: AccountRead | null = account,
    open = false;
  rpc.getMultipleAccounts = async (addresses, opts) => {
    expect(opts).toEqual({
      commitment: "finalized",
      minContextSlot: contextSlot,
    });
    expect(addresses).toEqual([
      expected.address,
      ...config.registry.sources.map((s) =>
        deriveAta(expected.address, s.mint),
      ),
    ]);
    return {
      contextSlot: terminal?.contextSlot ?? contextSlot,
      accounts: [terminal, null, open ? account : null, null],
    };
  };
  const run = () =>
    replayProbeCustody(rpc, config.registry, budget, flow, {
      expected,
      contextSlot,
      mandateRent: plan.rent,
      createsPayout: true,
    });
  for (terminal of [
    null,
    { ...account, lamports: "1328701" },
    { ...account, contextSlot: String(BigInt(contextSlot) - 1n) },
  ])
    await expect(run()).rejects.toThrow("stale history or open source vault");
  terminal = account;
  open = true;
  await expect(run()).rejects.toThrow("stale history or open source vault");
  open = false;
  terminal = {
    ...account,
    data: encodeMandate({
      ...expected,
      accounting: { ...expected.accounting, raised: "1994998" },
    }),
  };
  await expect(run()).rejects.toThrow("incorrect probe terminal state");
  terminal = account;
  rpc.getSignatureStatus = async () => ({
    confirmationStatus: "confirmed",
    slot: flow.setup.slot,
    err: null,
  });
  await expect(run()).rejects.toThrow(
    "pending, rejected or conflicting status",
  );
  rpc.getSignatureStatus = async () => null;
  const { owner, planner, recipient, terms, nonceHex } = expected;
  const unsigned = buildTransaction({
    feePayer: owner,
    blockhash: expected.address,
    computeUnitLimit: 400000,
    priorityFeeMicroLamports: 0n,
    instructions: [
      buildCreateAndFundInstruction(config.registry, {
        owner,
        planner,
        recipient,
        terms,
        nonceHex,
      }),
    ],
  });
  const pre = unsigned.message.staticAccountKeys.map(() => "10000000");
  rpc.request = async (method, params) => {
    expect(method).toBe("getTransaction");
    expect(params?.[0]).toBe(flow.setup.signature);
    expect(params?.[1]).toMatchObject({ commitment: "finalized" });
    return {
      slot: flow.setup.slot,
      transaction: [
        Buffer.from(unsigned.serialize()).toString("base64"),
        "base64",
      ],
      meta: {
        err: null,
        fee: "5000",
        computeUnitsConsumed: "118098",
        logMessages: [],
        preBalances: pre,
        postBalances: ["9995000", ...pre.slice(1)],
        preTokenBalances: [],
        postTokenBalances: [],
      },
    };
  };
  await expect(run()).rejects.toThrow("incorrect signature");
});
