/**
 * TradrBot Points, season 1.
 * - GET  /api/points/window?from&to     round points per wallet in [from, to) (volume + liquidation): the
 *                                       distributor's input for a round
 * - GET  /api/points/liquidation-pool   the liquidation pool: liquidated margin (USD), tier in force, points so far
 * - GET  /api/points/:user              season total and rank, this round (window, pool, estimate), referrals,
 *                                       onboarding/agent bonuses, the wallet's liquidation-pool points, recent closes
 * - POST /api/referrals                 { referee, referrer (address or username), issuedAt, signature }: the referee's
 *                                       `signMessage` of `referralMessage` with the resolved address. Once, before any trade.
 */
import { isAddress } from "@solana/kit";

import { cluster } from "../../shared/config.js";
import { RateLimiter, usd } from "../../shared/http.js";
import { big, type Db } from "../db.js";
import { freshIssuedAt, referralMessage, verifyMessage } from "../messages.js";
import { FIRST_AGENT_TRADE_POINTS, liquidationPoolStatus, ONBOARDING_POINTS, POINTS, REFERRAL } from "../points.js";
import type { Season } from "../season.js";
import type { Store } from "../store.js";
import { comingSoon, type Features } from "../features.js";
import { ipOf, type App } from "../app.js";
import type { ChainReads } from "./chain.js";

const MAX_WINDOW = 120 * 86_400;

export function pointsRoutes(app: App, o: { db: Db; chain: ChainReads; season: Season; store: Store; features: Features }) {
  const { db } = o;

  app.get("/api/points/window", async (c) => {
    const from = c.req.query("from") ?? "";
    const to = c.req.query("to") ?? "";
    if (!/^\d{1,12}$/.test(from) || !/^\d{1,12}$/.test(to) || Number(to) <= Number(from) || Number(to) - Number(from) > MAX_WINDOW) {
      return c.json({ code: "INVALID_REQUEST", message: "from and to are unix seconds, to > from, at most 120 days apart." }, 400);
    }
    const rows = await o.season.roundPoints(BigInt(from), BigInt(to));
    const users = [...rows].map(([user, points]) => ({ user, points: points.toString() })).sort((a, b) => (BigInt(b.points) > BigInt(a.points) ? 1 : -1));
    return c.json({ from: Number(from), to: Number(to), total: users.reduce((s, u) => s + BigInt(u.points), 0n).toString(), users });
  });

  async function pool() {
    const weekAgo = Math.floor(Date.now() / 1000) - 7 * 86_400;
    const [{ rows }, week] = await Promise.all([
      db.query(`SELECT liquidated_margin FROM protocol WHERE id = 1`),
      db.query(`SELECT COALESCE(SUM(loss), 0) AS v FROM position WHERE status = 'liquidated' AND closed_at >= $1`, [weekAgo]),
    ]);
    const s = liquidationPoolStatus(big(rows[0]?.liquidated_margin));
    return {
      liquidated: usd(s.liquidated),
      cap: usd(s.cap),
      progressBps: s.progressBps,
      pointsAwarded: s.pointsAwarded.toString(),
      pointsTotal: s.pointsTotal.toString(),
      last7d: usd(big(week.rows[0]?.v)), // margin liquidated in the last 7 days: the pace behind the app's estimate
      tier: s.tier && { index: s.tier.index, perUsd: Number(s.tier.perUsd), from: usd(s.tier.from), to: usd(s.tier.to), left: usd(s.tier.left) },
    };
  }
  app.get("/api/points/liquidation-pool", async (c) => c.json(await pool()));

  app.get("/api/points/:user", async (c) => {
    const user = c.req.param("user");
    if (!isAddress(user)) return c.json({ code: "INVALID_REQUEST", message: "Invalid wallet address." }, 400);
    const [standing, cfg, trader, refs, referredBy, recent, bonus, fromReferrals, liquidationPool, profile] = await Promise.all([
      o.season.standing(user),
      o.chain.config(),
      db.query(`SELECT first_deposit_at, first_agent_trade_at, rewards FROM trader WHERE address = $1`, [user]),
      db.query(`SELECT r.referee, COALESCE(SUM(p.points), 0) AS points FROM referral r LEFT JOIN position p ON p."user" = r.referee AND p.status <> 'open' WHERE r.referrer = $1 GROUP BY r.referee`, [user]),
      db.query(`SELECT referrer FROM referral WHERE referee = $1`, [user]),
      db.query(`SELECT id, points, bonus_points, notional, status, closed_at FROM position WHERE "user" = $1 AND status <> 'open' AND (points > 0 OR bonus_points > 0) ORDER BY closed_at DESC LIMIT 10`, [user]),
      db.query(`SELECT COALESCE(SUM(bonus_points), 0) AS bonus FROM position WHERE "user" = $1`, [user]),
      o.season.referral(user),
      pool(),
      o.store.byWallet(user),
    ]);
    const t = trader.rows[0] as { first_deposit_at: string | null; first_agent_trade_at: string | null; rewards: string } | undefined;
    const end = cfg.roundStart + BigInt(cfg.roundLength);
    const window = await o.season.roundPoints(cfg.roundStart, end);
    const all = [...window.values()].reduce((s, x) => s + x, 0n);
    const mine = window.get(user) ?? 0n;
    const pot = cfg.roundOpen ? cfg.roundBudget : cfg.rewardsPool;
    const referees = refs.rows as { referee: string; points: string }[];
    return c.json({
      user,
      season: 1,
      total: standing.total.toString(),
      rank: standing.rank,
      round: {
        number: Number(cfg.round),
        windowStart: Number(cfg.roundStart),
        windowEnd: Number(end),
        pool: usd(pot),
        points: mine.toString(),
        allPoints: all.toString(),
        estimate: usd(all > 0n ? (pot * mine) / all : 0n),
        sharePct: cfg.rewardsShareBps / 200, // share of the stakers' half of every fee → % of all fees
      },
      referrals: {
        code: profile?.username ?? user,
        referredBy: (referredBy.rows[0] as { referrer: string } | undefined)?.referrer ?? null,
        invited: referees.length,
        active: referees.filter((r) => big(r.points) >= REFERRAL.unlockAt).length,
        points: fromReferrals.toString(),
        rules: { bonus: Number(REFERRAL.bonus), unlockAt: Number(REFERRAL.unlockAt), sharePct: Number(REFERRAL.shareBps) / 100 },
      },
      yield: { total: usd(big(t?.rewards)) },
      onboarding: { points: Number(ONBOARDING_POINTS), done: !!t?.first_deposit_at },
      agentBonus: { points: Number(FIRST_AGENT_TRADE_POINTS), done: !!t?.first_agent_trade_at },
      liquidationPool: { ...liquidationPool, yours: big(bonus.rows[0]?.bonus).toString() },
      recent: (recent.rows as { id: string; points: string; bonus_points: string; notional: string; status: string; closed_at: string }[]).map((p) => ({
        id: p.id,
        points: (big(p.points) + big(p.bonus_points)).toString(),
        liquidationBonus: big(p.bonus_points).toString(),
        notional: usd(big(p.notional)),
        liquidated: p.status === "liquidated",
        at: Number(p.closed_at),
      })),
      rules: { perHundredUsd: Number(POINTS.perHundredUsd), minHoldSec: Number(POINTS.minHoldSec), fullHoldSec: Number(POINTS.fullHoldSec) },
    });
  });

  const ipLimit = new RateLimiter(10, 0.2);
  app.post("/api/referrals", async (c) => {
    if (!ipLimit.allow(ipOf(c))) return c.json({ code: "RATE_LIMITED", message: "Too many attempts. Please wait a minute." }, 429);
    if (!(await o.features.on("referrals"))) return c.json(comingSoon("Invites"), 403);
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ code: "INVALID_REQUEST", message: "Invalid JSON." }, 400);
    }
    const referee = String(body?.referee ?? "");
    const code = String(body?.referrer ?? "").trim();
    const issuedAt = Number(body?.issuedAt);
    if (!isAddress(referee)) return c.json({ code: "INVALID_REQUEST", message: "Invalid wallet address." }, 400);
    // The invite code is the referrer's address or username; the referee signed the resolved address.
    const referrer = isAddress(code) ? code : (await o.store.byUsername(code.toLowerCase()))?.wallet;
    if (!referrer) return c.json({ code: "NOT_FOUND", message: "This invite link is not valid." }, 404);
    if (referrer === referee) return c.json({ code: "SELF_REFERRAL", message: "You cannot invite yourself." }, 400);
    if (!freshIssuedAt(issuedAt)) {
      return c.json({ code: "CHALLENGE_EXPIRED", message: "This signature has expired. Please sign again." }, 410);
    }
    if (!(await verifyMessage(referee, referralMessage(referee, referrer, issuedAt, cluster()), body?.signature))) {
      return c.json({ code: "INVALID_SIGNATURE", message: "The signature does not belong to this wallet." }, 401);
    }
    const { rows } = await db.query(`SELECT trades FROM trader WHERE address = $1`, [referee]);
    if (Number(rows[0]?.trades ?? 0) > 0) return c.json({ code: "ALREADY_TRADING", message: "Invites are for new accounts: this wallet has already traded." }, 409);
    if (!(await o.store.setReferrer(referee, referrer))) return c.json({ code: "ALREADY_REFERRED", message: "This wallet already accepted an invite." }, 409);
    o.season.forget();
    return c.json({ referee, referrer });
  });
}
