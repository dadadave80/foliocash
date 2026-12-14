import { test, expect } from "bun:test";
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  SourceIndexSchema,
  U64Schema,
  PositiveU64Schema,
} from "@foliocash/contracts";
import { quote, reserve } from "../src";
import { marketFixture } from "./market";

const fees = z.object({
  protocol: U64Schema,
  fund: U64Schema,
  creator: U64Schema,
});
const legSchema = z.object({
  sourceIndex: SourceIndexSchema,
  sourceTokenIndex: z.union([z.literal(0), z.literal(1)]),
  feeOn: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  enableCreatorFee: z.boolean(),
  tradeFeeRate: U64Schema,
  protocolFeeRate: U64Schema,
  fundFeeRate: U64Schema,
  creatorFeeRate: U64Schema,
  amountIn: PositiveU64Schema,
  credit: PositiveU64Schema,
  sourceBalance: U64Schema,
  sourceBalanceAfter: U64Schema,
  settlementBalance: U64Schema,
  settlementBalanceAfter: U64Schema,
  sourceAccrued: fees,
  sourceAccruedAfter: fees,
  settlementAccrued: fees,
  settlementAccruedAfter: fees,
});
const reportSchema = z.object({
  scope: z.string().startsWith("Isolated loopback validator only."),
  genesis: z.string().min(32),
  devnetCpmmSha256: z.literal(
    "30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1",
  ),
  rows: z.array(
    z.object({
      expectedError: z.string().nullable(),
      successfulSwapCpis: z.number().int().nonnegative(),
      credited: z.array(PositiveU64Schema),
      observedLegs: z.array(legSchema).optional(),
    }),
  ),
});

test("pinned CPMM loopback replay matches every committed credit, vault delta and fee accrual", async () => {
  const report = reportSchema.parse(
    await Bun.file(
      import.meta.dir + "/../../../artifacts/program-local.json",
    ).json(),
  );
  expect(report.genesis).not.toBe(DEVNET_GENESIS_HASH);
  const { pools } = await marketFixture().load();
  const modes = new Set<string>();
  let compared = 0;
  for (const row of report.rows) {
    const legs = row.observedLegs ?? [];
    expect(legs.map(({ credit }) => credit)).toEqual(row.credited);
    // An earlier successful CPI cannot produce a receipt in a failed batch.
    expect(legs.length).toBe(
      row.expectedError === null ? row.successfulSwapCpis : 0,
    );
    for (const l of legs) {
      // The test descriptor supplies only inert addresses and open status.
      // Every reserve, direction, fee and input comes from validator evidence.
      const q = quote(
        {
          ...pools[l.sourceIndex],
          ...l,
          creatorFeeShareRate: "0",
          sourceReserve: reserve(l.sourceBalance, l.sourceAccrued),
          settlementReserve: reserve(l.settlementBalance, l.settlementAccrued),
        },
        l.amountIn,
      );
      compared++;
      modes.add(l.enableCreatorFee ? q.creatorFeeSide : "disabled");
      expect(q.netOut).toBe(l.credit);
      expect(BigInt(l.sourceBalanceAfter) - BigInt(l.sourceBalance)).toBe(
        BigInt(l.amountIn),
      );
      expect(
        BigInt(l.settlementBalance) - BigInt(l.settlementBalanceAfter),
      ).toBe(BigInt(q.netOut));
      expect(l.sourceAccruedAfter).toEqual({
        protocol: String(
          BigInt(l.sourceAccrued.protocol) + BigInt(q.protocolFee),
        ),
        fund: String(BigInt(l.sourceAccrued.fund) + BigInt(q.fundFee)),
        creator: String(
          BigInt(l.sourceAccrued.creator) +
            (q.creatorFeeSide === "source" ? BigInt(q.creatorFee) : 0n),
        ),
      });
      expect(l.settlementAccruedAfter).toEqual({
        ...l.settlementAccrued,
        creator: String(
          BigInt(l.settlementAccrued.creator) +
            (q.creatorFeeSide === "settlement" ? BigInt(q.creatorFee) : 0n),
        ),
      });
    }
  }
  expect(compared).toBeGreaterThanOrEqual(7);
  expect([...modes].sort()).toEqual(["disabled", "settlement", "source"]);
});
