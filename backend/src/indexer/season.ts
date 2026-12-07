/**
 * Season points per wallet: volume points + liquidation-pool bonus (stored per position at close), onboarding and
 * first-agent-trade bonuses (dated on the trader row), referral points (derived from the referees' closes) and posts on X
 * (tweets.ts).
 * The weekly USDG round counts volume points + liquidation-pool bonus (`roundPoints`): both cost real money (fees,
 * lost margin). Onboarding, agent and referral bonuses stay out, so fresh wallets can't farm the round. Totals and rounds are cached a few seconds.
 */
import { big, type Db } from "./db.js";
import { FIRST_AGENT_TRADE_POINTS, ONBOARDING_POINTS, referralPoints, type Close } from "./points.js";
import { tweetPoints } from "./tweets.js";

export function createSeason(db: Db, cacheMs = 15_000) {
  let cache: { at: number; totals: Map<string, bigint>; ranked: string[] } | undefined;

  /** Season totals: every kind of points. */
  async function totals(): Promise<Map<string, bigint>> {
    const [closes, bonuses, refs, posts] = await Promise.all([
      db.query(`SELECT "user", points, bonus_points, closed_at FROM position WHERE status <> 'open' ORDER BY closed_at, id`),
      db.query(`SELECT address, first_deposit_at, first_agent_trade_at FROM trader WHERE first_deposit_at IS NOT NULL OR first_agent_trade_at IS NOT NULL`),
      db.query(`SELECT referee, referrer FROM referral`),
      tweetPoints(db),
    ]);
    const out = new Map<string, bigint>();
    const add = (u: string, p: bigint) => p && out.set(u, (out.get(u) ?? 0n) + p);
    const volume: Close[] = [];
    for (const r of closes.rows as { user: string; points: string; bonus_points: string; closed_at: string }[]) {
      volume.push({ user: r.user, points: big(r.points), at: big(r.closed_at) });
      add(r.user, big(r.points) + big(r.bonus_points));
    }
    for (const r of bonuses.rows as { address: string; first_deposit_at: string | null; first_agent_trade_at: string | null }[]) {
      if (r.first_deposit_at !== null) add(r.address, ONBOARDING_POINTS);
      if (r.first_agent_trade_at !== null) add(r.address, FIRST_AGENT_TRADE_POINTS);
    }
    const referrerOf = new Map((refs.rows as { referee: string; referrer: string }[]).map((r) => [r.referee, r.referrer]));
    for (const [u, p] of referralPoints(referrerOf, volume)) add(u, p);
    for (const t of posts) add(t.wallet, t.points);
    return out;
  }

  async function season() {
    if (!cache || Date.now() - cache.at > cacheMs) {
      const all = await totals();
      cache = { at: Date.now(), totals: all, ranked: [...all].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).map(([u]) => u) };
    }
    return cache;
  }

  const rounds = new Map<string, { at: number; v: Promise<Map<string, bigint>> }>();
  /** Volume + liquidation-pool points per wallet from closes in [from, to): a rewards round's shares. */
  function roundPoints(from: bigint, to: bigint) {
    const key = `${from}:${to}`;
    const hit = rounds.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.v;
    const v = db
      .query(`SELECT "user", SUM(points + bonus_points) AS points FROM position WHERE status <> 'open' AND closed_at >= $1 AND closed_at < $2 AND points + bonus_points > 0 GROUP BY "user"`, [from.toString(), to.toString()])
      .then(({ rows }) => new Map((rows as { user: string; points: string }[]).map((r) => [r.user, big(r.points)])));
    if (rounds.size > 100) rounds.clear();
    rounds.set(key, { at: Date.now(), v });
    v.catch(() => rounds.delete(key));
    return v;
  }

  return {
    roundPoints,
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
    forget: () => {
      cache = undefined;
      rounds.clear();
    },
  };
}
export type Season = ReturnType<typeof createSeason>;
