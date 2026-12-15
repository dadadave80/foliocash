// The public launch is signed. The later bank and RPC pages are offline
// fixtures and do not establish the current state of either wallet.
import { expect, test } from "bun:test";
import { DevnetConfigSchema, LaunchBudgetSchema } from "@foliocash/contracts";
import { bindRuntime } from "@foliocash/service-auth";
import signed from "../../artifacts/bootstrap-manifest.json";
import benchmarks from "../../config/benchmarks.json";
import devnet from "../../config/devnet.json";
import limits from "../../config/launch-budget.json";
import { verifyOpeningHistory } from "../operations/opening-history";

const config = DevnetConfigSchema.parse(devnet);
const budget = LaunchBudgetSchema.parse(limits);
const { grantTreasury, relayer } = budget;
const report = bindRuntime(signed, config, budget, benchmarks, {
  bootstrapAuthority: budget.bootstrapAuthority,
  programAddress: config.registry.programAddress,
});
const finalSlot = BigInt(signed.transactions.at(-1)!.slot);
const bank = String(finalSlot + 1n);
const commitments = ["finalized", "confirmed"] as const;
type Commitment = (typeof commitments)[number];

function landed(name: string) {
  const { signature, slot } = signed.transactions.find((t) => t.name === name)!;
  return {
    signature,
    slot,
    err: null,
    confirmationStatus: "finalized",
    memo: null,
  };
}
type Entry = ReturnType<typeof landed>;
type Change = (
  wallet: string,
  commitment: Commitment,
  rows: Entry[],
) => unknown;

function fixture() {
  const funds = { ...structuredClone(signed.treasury), contextSlot: bank };
  const transactions = structuredClone(signed.transactions);
  const launch = { budget, report: { ...report, transactions } };
  const calls: unknown[] = [];
  const verify = (change: Change = (_, __, page) => page) =>
    verifyOpeningHistory(
      {
        async request(method, params) {
          if (method !== "getSignaturesForAddress" || !params)
            throw Error("Unexpected RPC");
          calls.push(params);
          const wallet = String(params[0]);
          const { commitment, limit } = params[1] as {
            commitment: Commitment;
            limit: number;
          };
          const rows = [landed("prefund")];
          if (wallet === grantTreasury)
            rows.push(
              landed("supply-2"),
              landed("supply-1"),
              landed("supply-0"),
            );
          else if (wallet !== relayer) throw Error("Unexpected wallet");
          const result = change(wallet, commitment, rows);
          return Array.isArray(result) ? result.slice(0, limit) : result;
        },
      },
      launch,
      funds,
    );
  return { verify, funds, transactions, calls };
}

test("opening requires exactly three source allocations then the shared prefund on both confirmed and finalized history", async () => {
  const f = fixture();
  f.funds.contextSlot = "9007199254740993";
  await expect(f.verify()).resolves.toEqual({
    contextSlot: f.funds.contextSlot,
    claims: "50",
    attemptBudgetLamports: "5000000",
  });
  // Ask for one more record than expected so additional history cannot be
  // hidden behind a short limit. Preserve every bit of the bank fence.
  const minContextSlot = 9007199254740993n;
  expect(f.calls).toEqual([
    [grantTreasury, { commitment: "finalized", minContextSlot, limit: 5 }],
    [grantTreasury, { commitment: "confirmed", minContextSlot, limit: 5 }],
    [relayer, { commitment: "finalized", minContextSlot, limit: 2 }],
    [relayer, { commitment: "confirmed", minContextSlot, limit: 2 }],
  ]);
});

test("a stale bank, missing receipt, repeated identity or impossible supply order fails before any history read", async () => {
  type Fixture = ReturnType<typeof fixture>;
  const mutations: ((f: Fixture) => void)[] = [
    (f) => (f.funds.contextSlot = signed.treasury.contextSlot),
    (f) => (f.funds.contextSlot = String(finalSlot - 1n)),
    (f) => (f.funds.contextSlot = "0" + bank),
    (f) => f.transactions.push({ ...f.transactions[0], name: "extra" }),
    (f) => (f.transactions[0].name = f.transactions[1].name),
    (f) => (f.transactions.at(-1)!.state = "confirmed"),
  ];
  for (const name of ["supply-0", "supply-1", "supply-2", "prefund"])
    mutations.push((f) =>
      f.transactions.splice(
        f.transactions.findIndex((row) => row.name === name),
        1,
      ),
    );
  for (const name of ["supply-0", "supply-2"])
    mutations.push((f) => {
      f.transactions.find((row) => row.name === name)!.slot =
        landed("supply-1").slot;
    });
  for (const change of mutations) {
    const f = fixture();
    change(f);
    await expect(f.verify()).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  }
});

test("the exact opening identities, protected rents, native budgets, inventory and remaining capacity are mandatory", async () => {
  const { funds } = fixture();
  const changes: Partial<typeof funds>[] = [
    { grantTreasury: relayer },
    { relayer: grantTreasury },
    { fullyFunded: false },
    { remainingClaimCapacityByBalance: "0" },
    { remainingClaimCapacityByBalance: "49" },
    { nativeLamports: funds.minimumRetainedPerWallet },
    { relayerLamports: funds.minimumRetainedPerWallet },
    { sourceBalances: funds.sourceBalances.slice(1) },
  ];
  for (const delta of [-1n, 1n]) {
    for (const key of [
      "nativeLamports",
      "relayerLamports",
      "minimumRetainedPerWallet",
    ] as const)
      changes.push({ [key]: String(BigInt(funds[key]) + delta) });
    funds.sourceBalances.forEach((amount, i) => {
      const sourceBalances = [...funds.sourceBalances];
      sourceBalances[i] = String(BigInt(amount) + delta);
      changes.push({ sourceBalances });
    });
  }
  for (const change of changes) {
    const f = fixture();
    Object.assign(f.funds, change);
    await expect(f.verify()).rejects.toThrow("OPENING_BALANCE_MISMATCH");
    expect(f.calls).toHaveLength(0);
  }
});

// Corrupt only one bank's response for one address. Every other request
// still returns the exact expected history and unchanged opening balances.
async function rejectPage(
  wallet: string,
  commitment: Commitment,
  change: (rows: Entry[]) => unknown,
) {
  let reached = false;
  const f = fixture();
  await expect(
    f.verify((address, view, rows) => {
      if (address !== wallet || view !== commitment) return rows;
      reached = true;
      return change(rows);
    }),
  ).rejects.toThrow();
  expect(reached).toBeTrue();
}

test("one conflicting commitment, pruned page, failed status or unrecognized signature prevents handoff", async () => {
  for (const wallet of [grantTreasury, relayer]) {
    for (const view of commitments) {
      for (const change of [
        () => null,
        (rows: Entry[]) => rows.slice(0, -1),
        (rows: Entry[]) => [
          { ...rows[0], confirmationStatus: "confirmed" },
          ...rows.slice(1),
        ],
        (rows: Entry[]) => [
          { ...rows[0], err: "AccountInUse" },
          ...rows.slice(1),
        ],
        (rows: Entry[]) => [{ ...rows[0], slot: bank }, ...rows.slice(1)],
        (rows: Entry[]) => [
          { ...rows[0], signature: landed("supply-3").signature },
          ...rows.slice(1),
        ],
        (rows: Entry[]) => [...rows, landed("mint-0")],
      ])
        await rejectPage(wallet, view, change);
      await rejectPage(wallet, view, (rows) => [
        {
          ...landed("registry"),
          slot: bank,
          err: { InstructionError: ["2", { Custom: "6110" }] },
        },
        ...rows,
      ]);
    }
  }
  await rejectPage(grantTreasury, "confirmed", ([a, b, c]) => [a, b, c, c]);
  await rejectPage(grantTreasury, "finalized", ([a, b, c, d]) => [a, c, b, d]);
});

test("a provider unable to meet the minimum bank cannot fall back to an older view", async () => {
  const f = fixture();
  await expect(
    f.verify((address, view, rows) => {
      if (address === relayer && view === "confirmed")
        throw Error("Minimum context slot not reached");
      return rows;
    }),
  ).rejects.toThrow("Minimum context slot not reached");
  expect(f.calls).toHaveLength(4);
});
