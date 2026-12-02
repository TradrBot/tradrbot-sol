/**
 * Line-by-line port of the program's `math.rs` (itself the EVM PnLMath): liquidation trigger and close settlement.
 * Prices are WAD (1e18), sizes collateral units (6 decimals). bigint gives the 256-bit intermediates for free.
 */
export const BPS = 10_000n;
export const WAD = 10n ** 18n;
const REF_NOTIONAL_DIVISOR = 1_000_000n;

export type Impact = { baseRate: bigint; rateMultiplier: bigint; positionMultiplier: bigint; referenceNotional: bigint };

const mulDiv = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
const mulDivCeil = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;

/** Buffer snapshotted at open, clamped so the trigger always sits strictly before zero equity. */
export function liqBuffer(positionBuffer: number, marketBuffer: number, leverage: number): bigint {
  const b = BigInt(positionBuffer !== 0 ? positionBuffer : marketBuffer);
  const max = (BPS - 1n) / BigInt(leverage);
  return b < max ? b : max;
}

export function liquidationDistance(entryPrice: bigint, leverage: bigint, bufferBps: bigint): bigint {
  const zeroEquity = entryPrice / leverage;
  const buffer = mulDivCeil(entryPrice, bufferBps, BPS);
  return zeroEquity > buffer ? zeroEquity - buffer : 0n;
}

export type LiquidationInput = { entryPrice: bigint; leverage: number; isLong: boolean; liqBufferBps: number };

/** Long: liquidatable at or below this price. Short: at or above. */
export function liquidationPrice(p: LiquidationInput, marketBuffer: number): bigint {
  const dist = liquidationDistance(p.entryPrice, BigInt(p.leverage), liqBuffer(p.liqBufferBps, marketBuffer, p.leverage));
  return p.isLong ? p.entryPrice - dist : p.entryPrice + dist;
}

export function isLiquidatable(p: LiquidationInput, marketBuffer: number, price: bigint): boolean {
  const liq = liquidationPrice(p, marketBuffer);
  return p.isLong ? price <= liq : price >= liq;
}

/** scale = (1 - baseRate) / (1 + 1/(move*rateMultiplier) + refNotional/(1e6*move*positionMultiplier)) */
export function impactScale(mv: bigint, p: Impact): bigint {
  if (mv === 0n) return 0n;
  const d1 = mulDiv(mv, p.rateMultiplier, WAD);
  const d2 = mulDiv(mv, p.positionMultiplier, WAD);
  if (d1 === 0n || d2 === 0n) return 0n;
  const term1 = mulDiv(WAD, WAD, d1);
  const term2 = mulDiv(p.referenceNotional, WAD, d2 * REF_NOTIONAL_DIVISOR);
  return mulDiv(WAD - p.baseRate, WAD, WAD + term1 + term2);
}

export function winningGain(notional: bigint, entryPrice: bigint, diff: bigint, deadbandDivisor: bigint, impact: Impact): bigint {
  const band = entryPrice / deadbandDivisor;
  if (diff <= band) return 0n;
  const effDiff = diff - band;
  const rawGain = mulDiv(notional, effDiff, entryPrice);
  return mulDiv(rawGain, impactScale(mulDiv(effDiff, WAD, entryPrice), impact), WAD);
}

export type SettleInput = {
  margin: bigint;
  leverage: number;
  entryPrice: bigint;
  exitPrice: bigint;
  isLong: boolean;
  deadbandDivisor: number;
  impact: Impact;
};

/** Gain before the win fee, or loss rounded up and capped at margin. One of the two is 0. */
export function settle(i: SettleInput): { gain: bigint; loss: bigint } {
  if (i.exitPrice === i.entryPrice) return { gain: 0n, loss: 0n };
  const up = i.exitPrice > i.entryPrice;
  const diff = up ? i.exitPrice - i.entryPrice : i.entryPrice - i.exitPrice;
  const notional = i.margin * BigInt(i.leverage);
  if (up === i.isLong) return { gain: winningGain(notional, i.entryPrice, diff, BigInt(i.deadbandDivisor), i.impact), loss: 0n };
  const loss = mulDivCeil(notional, diff, i.entryPrice);
  return { gain: 0n, loss: loss < i.margin ? loss : i.margin };
}

/** Hold fee so far: margin × bps/day × days held, never more than what the loss leaves. */
export function holdFee(margin: bigint, bpsPerDay: number, heldSeconds: bigint, loss: bigint): bigint {
  const hold = (margin * BigInt(bpsPerDay) * (heldSeconds > 0n ? heldSeconds : 0n)) / (BPS * 86_400n);
  const room = margin - loss;
  return hold < room ? hold : room;
}

/** Pyth integer price with exponent → WAD, like the program's `to_wad`. */
export function pythToWad(value: bigint, expo: number): bigint {
  if (expo > 0 || expo < -18) throw new Error(`unsupported exponent ${expo}`);
  return value * 10n ** BigInt(18 + expo);
}
