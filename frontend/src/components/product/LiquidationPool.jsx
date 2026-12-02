import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchLiquidationPool } from "@/lib/tradrbotApi";
import { LIQUIDATION_POOL, fmtPoints, liquidationPoolTier } from "@/lib/points";

const usd = (v) => `$${Math.round(v).toLocaleString("en-US")}`;

function useLiquidationPool() {
  const { data } = usePolledData("liquidation-pool", fetchLiquidationPool, 60_000);
  if (!data) return null;
  const liquidated = Math.min(Number(data.liquidated ?? 0), LIQUIDATION_POOL.cap);
  return { liquidated, tier: liquidationPoolTier(liquidated), progress: liquidated / LIQUIDATION_POOL.cap };
}

/** One line for the liquidation notice: what the pool pays right now. */
export function LiquidationPoolLine() {
  const pool = useLiquidationPool();
  if (!pool) return null;
  return pool.tier
    ? <>Liquidated margin earns {fmtPoints(pool.tier.perUsd)} pts per $ from the liquidation pool ({usd(pool.liquidated)} of {usd(LIQUIDATION_POOL.cap)} so far).</>
    : <>The liquidation pool is complete: {usd(LIQUIDATION_POOL.cap)} of margin liquidated.</>;
}

/** Points page card: the pool's progress toward $1M and the tier it is in. */
export default function LiquidationPool() {
  const pool = useLiquidationPool();
  return (
    <section className="tb-card tb-liq-pool" aria-label="Liquidation points pool">
      <h2>Liquidation pool</h2>
      <p>Margin lost to liquidations earns bonus points until {usd(LIQUIDATION_POOL.cap)} has been liquidated across TradrBot. Earlier is worth more.</p>
      <div className="tb-liq-bar" role="progressbar" aria-label="Liquidated so far" aria-valuemin={0} aria-valuemax={LIQUIDATION_POOL.cap} aria-valuenow={pool?.liquidated ?? 0}>
        <i style={{ width: `${(pool?.progress ?? 0) * 100}%` }} />
      </div>
      <p className="tb-liq-progress">{pool ? <><b>{usd(pool.liquidated)}</b> of {usd(LIQUIDATION_POOL.cap)} liquidated</> : "Loading the pool…"}</p>
      <ol className="tb-liq-tiers">
        {LIQUIDATION_POOL.tiers.map((t) => (
          <li key={t.from} className={pool?.tier === t ? "is-current" : pool && pool.liquidated >= t.to ? "is-done" : ""}>
            <span>{usd(t.from)}–{usd(t.to)}</span>
            <b>{fmtPoints(t.perUsd)} pts / $</b>
            {pool?.tier === t && <em className="tb-pill">Now</em>}
          </li>
        ))}
      </ol>
    </section>
  );
}
