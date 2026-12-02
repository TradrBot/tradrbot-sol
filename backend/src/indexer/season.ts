/**
 * Season points per wallet: volume points + liquidation-pool bonus (stored per position at close), onboarding and
 * first-agent-trade bonuses (dated on the trader row) and referral points (derived from the referees' closes).
 * Any window [from, to) can be counted, which is what the weekly rewards round uses. Totals are cached a few seconds.
 */
import { big, type Db } from "./db.js";
import { FIRST_AGENT_TRADE_POINTS, ONBOARDING_POINTS, referralPoints, type Close } from "./points.js";

export function createSeason(db: Db, cacheMs = 15_000) {
  let cache: { at: number; totals: Map<string, bigint>; ranked: string[] } | undefined;

  async function windowPoints(from = 0n, to = 2n ** 62n): Promise<Map<string, bigint>> {
    const [closes, bonuses, refs] = await Promise.all([
      db.query(`SELECT "user", points, bonus_points, closed_at FROM position WHERE status <> 'open' ORDER BY closed_at, id`),
      db.query(`SELECT address, first_deposit_at, first_agent_trade_at FROM trader WHERE first_deposit_at IS NOT NULL OR first_agent_trade_at IS NOT NULL`),
      db.query(`SELECT referee, referrer FROM referral`),
    ]);
    const out = new Map<string, bigint>();
    const add = (u: string, p: bigint) => p && out.set(u, (out.get(u) ?? 0n) + p);
    const inWindow = (t: bigint) => t >= from && t < to;
    const volume: Close[] = [];
    for (const r of closes.rows as { user: string; points: string; bonus_points: string; closed_at: string }[]) {
      const at = big(r.closed_at);
      volume.push({ user: r.user, points: big(r.points), at });
      if (inWindow(at)) add(r.user, big(r.points) + big(r.bonus_points));
    }
    for (const r of bonuses.rows as { address: string; first_deposit_at: string | null; first_agent_trade_at: string | null }[]) {
      if (r.first_deposit_at !== null && inWindow(big(r.first_deposit_at))) add(r.address, ONBOARDING_POINTS);
      if (r.first_agent_trade_at !== null && inWindow(big(r.first_agent_trade_at))) add(r.address, FIRST_AGENT_TRADE_POINTS);
    }
    const referrerOf = new Map((refs.rows as { referee: string; referrer: string }[]).map((r) => [r.referee, r.referrer]));
    for (const [u, p] of referralPoints(referrerOf, volume, from, to)) add(u, p);
    return out;
  }

  async function season() {
    if (!cache || Date.now() - cache.at > cacheMs) {
      const totals = await windowPoints();
      cache = { at: Date.now(), totals, ranked: [...totals].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).map(([u]) => u) };
    }
    return cache;
  }

  return {
    windowPoints,
    async standing(user: string) {
      const s = await season();
      const total = s.totals.get(user) ?? 0n;
      return { total, rank: total > 0n ? s.ranked.indexOf(user) + 1 : null };
    },
    /** Referral points only (for the points page), from the season's closes. */
    async referral(user: string) {
      const [closes, refs] = await Promise.all([
        db.query(`SELECT "user", points, closed_at FROM position WHERE status <> 'open' AND "user" IN (SELECT referee FROM referral WHERE referrer = $1) ORDER BY closed_at, id`, [user]),
        db.query(`SELECT referee FROM referral WHERE referrer = $1`, [user]),
      ]);
      const referrerOf = new Map((refs.rows as { referee: string }[]).map((r) => [r.referee, user]));
      const volume = (closes.rows as { user: string; points: string; closed_at: string }[]).map((r) => ({ user: r.user, points: big(r.points), at: big(r.closed_at) }));
      return referralPoints(referrerOf, volume).get(user) ?? 0n;
    },
    forget: () => (cache = undefined),
  };
}
export type Season = ReturnType<typeof createSeason>;
