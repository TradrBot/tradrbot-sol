import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchLiquidationPool } from "@/lib/tradrbotApi";
import { LIQUIDATION_POOL, fmtPoints, liquidationPoolLeft, liquidationPoolTier } from "@/lib/points";

const usd = (v) => `$${Math.round(v).toLocaleString("en-US")}`;
// The boost against the last tier (100 pts / $): 500 → x5, 250 → x2.5, 100 → x1.
const boostOf = (tier) => `x${(tier.perUsd / LIQUIDATION_POOL.tiers.at(-1).perUsd).toLocaleString("en-US")}`;

/** "~3 days", "~5 weeks"… from days at the current pace. */
function inTime(days) {
  if (!Number.isFinite(days)) return null;
  if (days < 1) return "less than a day";
  if (days < 14) return `~${Math.round(days)} day${Math.round(days) === 1 ? "" : "s"}`;
  if (days < 90) return `~${Math.round(days / 7)} weeks`;
  if (days < 730) return `~${Math.round(days / 30)} months`;
  return "over 2 years";
}

function useLiquidationPool() {
  const { data } = usePolledData("liquidation-pool", fetchLiquidationPool, 30_000);
  if (!data) return null;
  const liquidated = Math.min(Number(data.liquidated ?? 0), LIQUIDATION_POOL.cap);
  const perDay = Number(data.last7d ?? 0) / 7;
  return { liquidated, perDay, tier: liquidationPoolTier(liquidated), progress: liquidated / LIQUIDATION_POOL.cap, left: liquidationPoolLeft(liquidated) };
}

/** One line for the liquidation notice: what the pool pays right now. */
export function LiquidationPoolLine() {
  const pool = useLiquidationPool();
  if (!pool) return null;
  return pool.tier
    ? <>Liquidated margin earns {fmtPoints(pool.tier.perUsd)} pts per $ from the liquidation pool ({usd(pool.liquidated)} of {usd(LIQUIDATION_POOL.cap)} so far).</>
    : <>The liquidation pool is complete: {usd(LIQUIDATION_POOL.cap)} of margin liquidated.</>;
}

/** Header chip while the boost is open: "x5 Liquidation boost", to the card on the points page. */
export function LiquidationBoostChip() {
  const pool = useLiquidationPool();
  if (!pool?.tier) return null;
  return (
    <Link to="/points" hash="boost" className="tb-boost-chip" title={`Liquidation boost open: ${fmtPoints(pool.tier.perUsd)} pts per $ of margin liquidated`}>
      <i aria-hidden="true" />
      <strong>{boostOf(pool.tier)}</strong>
      <span>Liquidation boost</span>
    </Link>
  );
}

/** Counts from the last shown value to `value` (down when someone is liquidated). */
function useCounter(value) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    if (value === null) return;
    const start = from.current ?? value;
    if (start === value) {
      from.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    let raf;
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 1200);
      setShown(start + (value - start) * (1 - (1 - k) ** 3));
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = value;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return shown;
}

/** Points page card: the liquidation boost, the points left in the pool and when it should close at this pace. */
export default function LiquidationPool() {
  const pool = useLiquidationPool();
  const counter = useCounter(pool ? pool.left : null);
  const open = !pool || !!pool.tier;
  const tierEnds = pool?.tier && pool.perDay > 0 ? inTime((pool.tier.to - pool.liquidated) / pool.perDay) : null;
  const poolEnds = pool?.tier && pool.perDay > 0 ? inTime((LIQUIDATION_POOL.cap - pool.liquidated) / pool.perDay) : null;
  const next = pool?.tier && LIQUIDATION_POOL.tiers[LIQUIDATION_POOL.tiers.indexOf(pool.tier) + 1];
  return (
    <section id="boost" className={`tb-card tb-liq-pool${open ? " is-open" : ""}`} aria-label="Liquidation boost">
      <div className="tb-liq-head">
        <span className="tb-liq-status"><i aria-hidden="true" />Liquidation boost {open ? "open" : "closed"}</span>
        {pool?.tier && <b className="tb-liq-boost" title={`${fmtPoints(pool.tier.perUsd)} pts per $ of margin liquidated`}>{boostOf(pool.tier)}</b>}
      </div>

      <p className="tb-liq-counter" aria-live="polite">
        <b>{pool ? fmtPoints(counter ?? pool.left) : "…"}</b>
        <span>points left in the pool</span>
      </p>
      <p className="tb-liq-sub">
        {pool?.tier
          ? <>Every $ of margin liquidated earns <b>{fmtPoints(pool.tier.perUsd)} pts</b> right now. Earlier is worth more.</>
          : pool ? <>All {usd(LIQUIDATION_POOL.cap)} has been liquidated. The pool is spent.</> : "Loading the pool…"}
      </p>

      <div className="tb-liq-bar" role="progressbar" aria-label="Liquidated so far" aria-valuemin={0} aria-valuemax={LIQUIDATION_POOL.cap} aria-valuenow={pool?.liquidated ?? 0}>
        <i style={{ width: `${(pool?.progress ?? 0) * 100}%` }} />
      </div>
      <p className="tb-liq-progress">{pool ? <><b>{usd(pool.liquidated)}</b> of {usd(LIQUIDATION_POOL.cap)} liquidated</> : null}</p>

      {pool?.tier && (
        <dl className="tb-liq-eta">
          <div>
            <dt>{boostOf(pool.tier)} ends</dt>
            <dd>{tierEnds ? `in ${tierEnds}` : `at ${usd(pool.tier.to)}`}</dd>
            <small>{next ? `then ${boostOf(next)}` : "then the pool closes"}</small>
          </div>
          <div>
            <dt>Pool closes</dt>
            <dd>{poolEnds ? `in ${poolEnds}` : `at ${usd(LIQUIDATION_POOL.cap)}`}</dd>
            <small>{pool.perDay > 0 ? `at this week's pace, ${usd(pool.perDay)}/day` : "no liquidations this week"}</small>
          </div>
        </dl>
      )}

      <ol className="tb-liq-tiers">
        {LIQUIDATION_POOL.tiers.map((t) => (
          <li key={t.from} className={pool?.tier === t ? "is-current" : pool && pool.liquidated >= t.to ? "is-done" : ""}>
            <span>{usd(t.from)}–{usd(t.to)}</span>
            <em>{boostOf(t)}</em>
            <b>{fmtPoints(t.perUsd)} pts / $</b>
          </li>
        ))}
      </ol>
    </section>
  );
}
