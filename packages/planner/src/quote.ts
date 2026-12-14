import { PositiveU64Schema, U64Schema, U64_MAX } from "@foliocash/contracts";
import { CurveCalculator, FeeOn } from "@raydium-io/raydium-sdk-v2";
import BN from "bn.js";
import { PlannerError } from "./data/provenance";
import type { AccruedFees, PoolSnapshot, SwapQuote } from "./types";

const RATE_DENOMINATOR = 1_000_000n;
function invalid(): never {
  throw new PlannerError(
    "POOL_INVALID",
    "Pool reserves, direction or fee configuration are invalid.",
  );
}
function amount(x: string) {
  if (!U64Schema.safeParse(x).success) invalid();
  return BigInt(x);
}
export function reserve(balance: string, accrued: AccruedFees): string {
  const net =
    amount(balance) -
    amount(accrued.protocol) -
    amount(accrued.fund) -
    amount(accrued.creator);
  if (net <= 0n) invalid();
  return String(net);
}

export function creatorOnInput(p: PoolSnapshot) {
  return (
    p.feeOn === FeeOn.BothToken ||
    (p.feeOn === FeeOn.OnlyTokenA && p.sourceTokenIndex === 0) ||
    (p.feeOn === FeeOn.OnlyTokenB && p.sourceTokenIndex === 1)
  );
}

export function validatePool(p: PoolSnapshot) {
  const creator = amount(p.creatorFeeRate);
  const trade = amount(p.tradeFeeRate);
  const inputRate =
    trade + (p.enableCreatorFee && creatorOnInput(p) ? creator : 0n);
  if (
    ![0, 1, 2].includes(p.feeOn) ||
    ![0, 1].includes(p.sourceTokenIndex) ||
    typeof p.enableCreatorFee !== "boolean" ||
    !Number.isInteger(p.status) ||
    p.status < 0 ||
    p.status > 255 ||
    creator >= RATE_DENOMINATOR ||
    inputRate >= RATE_DENOMINATOR ||
    // Both the pinned SDK and program split the combined fee by this denominator.
    (creatorOnInput(p) && inputRate === 0n) ||
    amount(p.protocolFeeRate) + amount(p.fundFeeRate) > RATE_DENOMINATOR ||
    amount(p.creatorFeeShareRate) > RATE_DENOMINATOR ||
    !U64Schema.safeParse(p.openTime).success ||
    reserve(p.sourceBalance, p.sourceAccrued) !== p.sourceReserve ||
    reserve(p.settlementBalance, p.settlementAccrued) !== p.settlementReserve
  )
    invalid();
}

export function isOpen(p: PoolSnapshot, unixTimestamp: string) {
  return (p.status & 4) === 0 && BigInt(unixTimestamp) >= BigInt(p.openTime);
}

export function makeQuoter(p: PoolSnapshot) {
  validatePool(p);
  const source = new BN(p.sourceReserve),
    settlement = new BN(p.settlementReserve);
  const trade = new BN(p.tradeFeeRate),
    creator = new BN(p.enableCreatorFee ? p.creatorFeeRate : "0");
  const protocol = new BN(p.protocolFeeRate),
    fund = new BN(p.fundFeeRate);
  const onInput = creatorOnInput(p);
  const maxInput = U64_MAX - BigInt(p.sourceBalance);

  function swap(input: bigint) {
    if (input <= 0n || input > maxInput)
      throw new PlannerError("QUOTE_INVALID", "Invalid or overflowing input.");
    try {
      return CurveCalculator.swapBaseInput(
        new BN(String(input)),
        source,
        settlement,
        trade,
        creator,
        protocol,
        fund,
        onInput,
      );
    } catch {
      throw new PlannerError(
        "QUOTE_INVALID",
        "The registered pool cannot be quoted with the pinned SDK.",
      );
    }
  }
  return {
    maxInput,
    output(input: bigint): bigint {
      if (input === 0n) return 0n;
      return BigInt(swap(input).outputAmount.toString());
    },
    quote(input: bigint): SwapQuote {
      const result = swap(input);
      return {
        amountIn: String(input),
        netOut: result.outputAmount.toString(),
        tradeFee: result.tradeFee.toString(),
        protocolFee: result.protocolFee.toString(),
        fundFee: result.fundFee.toString(),
        creatorFee: result.creatorFee.toString(),
        creatorFeeSide: onInput ? "source" : "settlement",
      };
    },
  };
}

/** Fee-inclusive, exact-input CPMM math for one isolated legacy SPL pool.
 * The caller must also establish the snapshot identity, freshness and trading status. */
export function quote(p: PoolSnapshot, amountIn: string): SwapQuote {
  return makeQuoter(p).quote(BigInt(PositiveU64Schema.parse(amountIn)));
}
