/**
 * The app's main data API, same paths and JSON as the EVM indexer (addresses base58, amounts USDG decimal strings,
 * prices decimal, times unix seconds):
 *   /api/account/:user  /api/positions/:user  /api/preview/:id  /api/history/:user  /api/markets  /api/stats
 *   /api/leaderboard  /api/config  /api/activity
 * Not ported (token-side, out of scope on Solana): staking, TRADR minted, /api/rate.
 */
import { isAddress, type Address } from "@solana/kit";
import type { Context } from "hono";

import { marketName, MARKETS } from "../../shared/config.js";
import { formatUnits, usd } from "../../shared/http.js";
import { holdFee, isLiquidatable, liquidationPrice, settle } from "../../shared/math.js";
import { big, type Db } from "../db.js";
import type { App } from "../app.js";
import type { Season } from "../season.js";
import type { Store } from "../store.js";
import { maxNotionalOf, type ChainReads } from "./chain.js";

const px = (v: bigint) => formatUnits(v, 18);
const PAGE = 50;
const MAX_PREVIEWS = 50;
const feedOf = (id: number) => MARKETS.find((m) => m.id === id)?.feedId;

type PositionRow = {
  id: string;
  address: string;
  user: string;
  market: number;
  is_long: boolean;
  margin: string;
  leverage: number;
  notional: string;
  entry_price: string;
  liq_buffer_bps: number;
  signer: string | null;
  status: string;
  opened_at: string;
  exit_price: string | null;
  pnl: string | null;
  fee: string | null;
  points: string | null;
  bonus_points: string | null;
  closed_at: string | null;
  close_tx: string | null;
};

/** What closing now would pay (same order as the program: settle, hold fee, then win/loss with the queue). */
function closeOutcome(i: { margin: bigint; gain: bigint; loss: bigint; winFeeBps: number; lossFeeBps: number; queueEmpty: boolean; lpCash: bigint; hold: bigint }) {
  if (i.gain > 0n && i.loss === 0n) {
    const fee = (i.gain * BigInt(i.winFeeBps)) / 10_000n;
    const net = i.gain - fee;
    const paidNow = i.queueEmpty ? (net < i.lpCash ? net : i.lpCash) : 0n;
    return { fee, payout: net, paidNow, queued: net - paidNow, returned: i.margin - i.hold + paidNow, pnl: net - i.hold };
  }
  const fee = (i.loss * BigInt(i.lossFeeBps)) / 10_000n;
  return { fee, payout: 0n, paidNow: 0n, queued: 0n, returned: i.margin - i.hold - i.loss, pnl: -i.loss - i.hold };
}

export function coreRoutes(app: App, o: { db: Db; chain: ChainReads; season: Season; store: Store }) {
  const { db, chain } = o;

  const userParam = (c: Context): Address | undefined => {
    const u = c.req.param("user") ?? "";
    return isAddress(u) ? u : undefined;
  };
  const bad = (c: Context, message: string) => c.json({ code: "INVALID_REQUEST", message }, 400);

  async function preview(p: PositionRow) {
    const [cfg, markets] = await Promise.all([chain.config(), chain.markets()]);
    const m = markets.get(p.market);
    if (!m) return undefined;
    const price = m.retired ? m.frozenPrice : chain.markPrice(feedOf(p.market) ?? "");
    if (price === undefined) return undefined;
    const margin = big(p.margin);
    const pos = { entryPrice: big(p.entry_price), leverage: p.leverage, isLong: p.is_long, liqBufferBps: p.liq_buffer_bps };
    if (isLiquidatable(pos, m.config.liqBufferBps, price)) {
      return { price, gain: 0n, loss: margin, fee: 0n, payout: 0n, paidNow: 0n, queued: 0n, returned: 0n, pnl: -margin, liquidatable: true };
    }
    const { gain, loss } = settle({ margin, leverage: p.leverage, entryPrice: pos.entryPrice, exitPrice: price, isLong: p.is_long, deadbandDivisor: cfg.limits.deadbandDivisor, impact: m.config.impact });
    const hold = holdFee(margin, cfg.holdFeeBpsPerDay, BigInt(Math.floor(Date.now() / 1000)) - big(p.opened_at), loss);
    const out = closeOutcome({ margin, gain, loss, winFeeBps: cfg.fees.winFeeBps, lossFeeBps: cfg.fees.lossFeeBps, queueEmpty: cfg.queueHead === cfg.queueTail, lpCash: cfg.lpCash, hold });
    return { price, gain, loss, ...out, liquidatable: false };
  }

  app.get("/api/account/:user", async (c) => {
    const user = userParam(c);
    if (!user) return bad(c, "Invalid wallet address.");
    const [balance, t, mine, standing] = await Promise.all([
      chain.balance(user),
      db.query(`SELECT * FROM trader WHERE address = $1`, [user]),
      db.query(`SELECT MIN(index) AS first, SUM(remaining) AS waiting FROM queue_entry WHERE "user" = $1 AND remaining > 0`, [user]),
      o.season.standing(user),
    ]);
    const r = t.rows[0] as Record<string, string | number | null> | undefined;
    const q = mine.rows[0] as { first: string | null; waiting: string | null };
    let queue = null;
    if (q.first !== null) {
      const { rows } = await db.query(`SELECT COUNT(*) AS n, SUM(remaining) AS ahead FROM queue_entry WHERE remaining > 0 AND index < $1`, [q.first]);
      queue = { waiting: usd(big(q.waiting)), position: Number(rows[0].n) + 1, ahead: usd(big(rows[0].ahead)) };
    }
    const n = (k: string) => Number(r?.[k] ?? 0);
    const u = (k: string) => usd(big(r?.[k] as string | null));
    return c.json({
      user,
      balance: usd(balance),
      queue,
      stats: {
        trades: n("trades"),
        open: n("open"),
        wins: n("wins"),
        losses: n("losses"),
        liquidations: n("liquidations"),
        realizedPnl: u("realized_pnl"),
        volume: u("volume"),
        feesPaid: u("fees_paid"),
        points: standing.total.toString(),
        deposited: u("deposited"),
        withdrawn: u("withdrawn"),
        rewards: u("rewards"),
      },
    });
  });

  app.get("/api/positions/:user", async (c) => {
    const user = userParam(c);
    if (!user) return bad(c, "Invalid wallet address.");
    const { rows } = await db.query(`SELECT * FROM position WHERE "user" = $1 AND status = 'open' ORDER BY id DESC`, [user]);
    const markets = await chain.markets().catch(() => undefined);
    const out = await Promise.all(
      (rows as PositionRow[]).map(async (p, i) => {
        const pre = i < MAX_PREVIEWS ? await preview(p).catch(() => undefined) : undefined;
        const m = markets?.get(p.market);
        return {
          id: p.id,
          address: p.address,
          market: marketName(p.market),
          instrumentId: p.market,
          side: p.is_long ? "long" : "short",
          margin: usd(big(p.margin)),
          leverage: p.leverage,
          entryPrice: px(big(p.entry_price)),
          markPrice: pre ? px(pre.price) : null,
          liquidationPrice: px(liquidationPrice({ entryPrice: big(p.entry_price), leverage: p.leverage, isLong: p.is_long, liqBufferBps: p.liq_buffer_bps }, m?.config.liqBufferBps ?? 0)),
          liquidatable: pre?.liquidatable ?? null,
          pnl: pre ? usd(pre.pnl) : null,
          openedAt: Number(p.opened_at),
          signer: p.signer,
        };
      }),
    );
    return c.json(out);
  });

  app.get("/api/preview/:id", async (c) => {
    const id = c.req.param("id");
    if (!/^\d{1,20}$/.test(id)) return bad(c, "Invalid position id.");
    const { rows } = await db.query(`SELECT * FROM position WHERE id = $1`, [id]);
    const p = rows[0] as PositionRow | undefined;
    if (!p) return c.json({ code: "NOT_FOUND", message: "Position not found." }, 404);
    if (p.status !== "open") return c.json({ code: "POSITION_NOT_OPEN", message: `The position is already ${p.status}.` }, 409);
    const pre = await preview(p);
    if (!pre) return c.json({ code: "NO_PRICE", message: "No current Pyth price for this market." }, 503);
    const fmt = (k: "gain" | "loss" | "fee" | "payout" | "pnl" | "paidNow" | "queued" | "returned") => usd(pre[k]);
    return c.json({
      id,
      price: px(pre.price),
      gain: fmt("gain"),
      loss: fmt("loss"),
      fee: fmt("fee"),
      payout: fmt("payout"),
      pnl: fmt("pnl"),
      paidNow: fmt("paidNow"),
      queued: fmt("queued"),
      returned: fmt("returned"),
      liquidatable: pre.liquidatable,
    });
  });

  const closeItem = (p: PositionRow) => ({
    type: p.status === "liquidated" ? "liquidation" : "close",
    id: p.id,
    address: p.address,
    market: marketName(p.market),
    side: p.is_long ? "long" : "short",
    margin: usd(big(p.margin)),
    leverage: p.leverage,
    entryPrice: px(big(p.entry_price)),
    exitPrice: px(big(p.exit_price)),
    pnl: usd(big(p.pnl)),
    fee: usd(big(p.fee)),
    points: (big(p.points) + big(p.bonus_points)).toString(),
    signer: p.signer,
    openedAt: Number(p.opened_at),
    at: Number(p.closed_at),
    tx: p.close_tx,
  });
  type TransferRow = { kind: string; amount: string; activation_fee: string | null; to: string | null; timestamp: string; tx: string };
  const moveItem = (t: TransferRow) => ({
    type: t.kind,
    amount: usd(big(t.amount)),
    ...(t.activation_fee ? { activationFee: usd(big(t.activation_fee)) } : {}),
    ...(t.to ? { to: t.to } : {}),
    at: Number(t.timestamp),
    tx: t.tx,
  });

  app.get("/api/history/:user", async (c) => {
    const user = userParam(c);
    if (!user) return bad(c, "Invalid wallet address.");
    const cursor = c.req.query("cursor");
    if (cursor !== undefined && !/^\d{1,12}$/.test(cursor)) return bad(c, "Invalid cursor.");
    const before = cursor ?? "4611686018427387904";
    const [closed, moves] = await Promise.all([
      db.query(`SELECT * FROM position WHERE "user" = $1 AND status <> 'open' AND closed_at < $2 ORDER BY closed_at DESC, id DESC LIMIT ${PAGE}`, [user, before]),
      db.query(`SELECT * FROM transfer WHERE "user" = $1 AND timestamp < $2 ORDER BY timestamp DESC LIMIT ${PAGE}`, [user, before]),
    ]);
    const merged = [...(closed.rows as PositionRow[]).map(closeItem), ...(moves.rows as TransferRow[]).map(moveItem)].sort((a, b) => b.at - a.at).slice(0, PAGE);
    const last = merged.at(-1)?.at;
    if ((closed.rows.length < PAGE && moves.rows.length < PAGE) || last === undefined) return c.json({ items: merged, next: null });
    // Everything at the last second comes in this page, so the next one (strictly before it) never splits a second.
    const [closedSame, movesSame] = await Promise.all([
      db.query(`SELECT * FROM position WHERE "user" = $1 AND status <> 'open' AND closed_at = $2 ORDER BY id DESC LIMIT 1000`, [user, last]),
      db.query(`SELECT * FROM transfer WHERE "user" = $1 AND timestamp = $2 LIMIT 1000`, [user, last]),
    ]);
    const items = [...merged.filter((i) => i.at > last), ...(closedSame.rows as PositionRow[]).map(closeItem), ...(movesSame.rows as TransferRow[]).map(moveItem)];
    return c.json({ items, next: String(last) });
  });

  app.get("/api/markets", async (c) => {
    const dayAgo = Math.floor(Date.now() / 1000) - 86_400;
    const [rows, onchain, day] = await Promise.all([
      db.query(`SELECT * FROM market`),
      chain.markets(),
      db.query(`SELECT market, SUM(notional) AS volume, COUNT(*) AS trades FROM position WHERE opened_at >= $1 GROUP BY market`, [dayAgo]),
    ]);
    return c.json(
      MARKETS.map((f) => {
        const m = rows.rows.find((r: { id: number }) => r.id === f.id) as Record<string, string | number | boolean | null> | undefined;
        const d = day.rows.find((r: { market: number }) => r.market === f.id) as { volume: string; trades: string } | undefined;
        const chainM = onchain.get(f.id);
        const price = chain.markPrice(f.feedId);
        return {
          instrumentId: f.id,
          name: f.name,
          price: price === undefined ? null : px(price),
          listed: !!chainM,
          retired: chainM?.retired ?? false,
          frozenPrice: chainM?.retired ? px(chainM.frozenPrice) : null,
          longOi: usd(big(m?.long_oi as string)),
          shortOi: usd(big(m?.short_oi as string)),
          longOiCap: chainM ? usd(chainM.risk.longOiCap) : null,
          shortOiCap: chainM ? usd(chainM.risk.shortOiCap) : null,
          minMargin: chainM ? usd(chainM.risk.minMargin) : null,
          minNotional: chainM ? usd(chainM.risk.minNotional) : null,
          maxNotional: chainM ? usd(maxNotionalOf(chainM)) : null,
          maxLeverage: chainM?.config.maxLeverage ?? null,
          liqBufferBps: chainM?.config.liqBufferBps ?? null,
          maxConfBps: chainM?.config.maxConfBps ?? null,
          volume: usd(big(m?.volume as string)),
          volume24h: usd(big(d?.volume)),
          trades24h: Number(d?.trades ?? 0),
          trades: Number(m?.trades ?? 0),
          open: Number(m?.open ?? 0),
          liquidations: Number(m?.liquidations ?? 0),
        };
      }),
    );
  });

  app.get("/api/stats", async (c) => {
    const [p, cfg, queued] = await Promise.all([
      db.query(`SELECT * FROM protocol WHERE id = 1`),
      chain.config(),
      db.query(`SELECT COUNT(*) AS n FROM queue_entry WHERE remaining > 0`),
    ]);
    const r = p.rows[0] as Record<string, string | number | null>;
    const b = (k: string) => big(r[k] as string);
    // Pool equity: free cash plus reserved losses, minus what winners still wait for.
    const bankroll = cfg.lpCash + cfg.sideBucket - cfg.totalQueued;
    return c.json({
      trades: Number(r.trades),
      open: Number(r.open),
      volume: usd(b("volume")),
      fees: usd(b("fees")),
      housePnl: usd(-b("trader_pnl")),
      deposits: usd(b("deposits")),
      withdrawals: usd(b("withdrawals")),
      queue: { total: usd(b("total_queued")), entries: Number(queued.rows[0].n) },
      bankroll: usd(bankroll > 0n ? bankroll : 0n),
      paused: cfg.tradingPaused,
      lastHeartbeat: r.last_heartbeat === null ? null : Number(r.last_heartbeat),
      liquidatedMargin: usd(b("liquidated_margin")),
    });
  });

  app.get("/api/leaderboard", async (c) => {
    const by = c.req.query("by") ?? "pnl";
    if (by !== "pnl" && by !== "volume") return bad(c, "by must be pnl or volume.");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? PAGE) || PAGE, 1), 100);
    const { rows } = await db.query(`SELECT * FROM trader WHERE trades > 0 ORDER BY ${by === "pnl" ? "realized_pnl" : "volume"} DESC LIMIT $1`, [limit]);
    const names = await o.store.usernames(rows.map((t: { address: string }) => t.address));
    return c.json(
      (rows as Record<string, string | number>[]).map((t, i) => ({
        rank: i + 1,
        user: t.address,
        username: names.get(t.address as string) ?? null,
        realizedPnl: usd(big(t.realized_pnl as string)),
        volume: usd(big(t.volume as string)),
        trades: Number(t.trades),
        wins: Number(t.wins),
      })),
    );
  });

  app.get("/api/config", async (c) => {
    const [cfg, markets] = await Promise.all([chain.config(), chain.markets()]);
    const l = cfg.limits;
    return c.json({
      fees: cfg.fees,
      agentFeeBps: cfg.agentFeeBps,
      holdFeeBpsPerDay: cfg.holdFeeBpsPerDay,
      limits: { intentTtl: l.intentTtl, escapeDelay: l.escapeDelay, minDeposit: usd(l.minDeposit), minWithdraw: usd(l.minWithdraw), activationFee: usd(l.activationFee), deadbandDivisor: l.deadbandDivisor },
      markets: MARKETS.map((f) => {
        const m = markets.get(f.id);
        return {
          instrumentId: f.id,
          name: f.name,
          maxLeverage: m?.config.maxLeverage ?? null,
          liqBufferBps: m?.config.liqBufferBps ?? null,
          maxConfBps: m?.config.maxConfBps ?? null,
          minMargin: m ? usd(m.risk.minMargin) : null,
          minNotional: m ? usd(m.risk.minNotional) : null,
          maxNotional: m ? usd(maxNotionalOf(m)) : null,
          longOiCap: m ? usd(m.risk.longOiCap) : null,
          shortOiCap: m ? usd(m.risk.shortOiCap) : null,
          impact: m
            ? {
                baseRate: px(m.config.impact.baseRate),
                rateMultiplier: px(m.config.impact.rateMultiplier),
                positionMultiplier: px(m.config.impact.positionMultiplier),
                referenceNotional: px(m.config.impact.referenceNotional),
              }
            : null,
        };
      }),
    });
  });

  const KINDS = ["open", "close", "liquidation", "deposit", "withdraw", "queued", "queuePaid", "distribution", "reward"];
  const PRESETS: Record<string, string[]> = { trades: ["open", "close", "liquidation"], money: ["deposit", "withdraw", "queued", "queuePaid", "reward"] };
  app.get("/api/activity", async (c) => {
    const s = new URL(c.req.url).searchParams;
    const kinds = s.get("kind")?.split(",").flatMap((k) => PRESETS[k] ?? (KINDS.includes(k) ? [k] : ["?"]));
    if (kinds?.includes("?")) return bad(c, `kind must be a comma list of: ${[...Object.keys(PRESETS), ...KINDS].join(", ")}.`);
    const user = s.get("user");
    if (user !== null && !isAddress(user)) return bad(c, "user must be a wallet address.");
    const market = s.get("market") === null ? null : Number(s.get("market"));
    if (market !== null && !MARKETS.some((m) => m.id === market)) return bad(c, `market must be one of: ${MARKETS.map((m) => m.id).join(", ")}.`);
    const limit = Number(s.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return bad(c, "limit must be a whole number from 1 to 100.");
    const cursor = s.get("cursor");
    if (cursor !== null && !/^\d{1,30}$/.test(cursor)) return bad(c, "Invalid cursor.");
    const { rows } = await db.query(
      `SELECT * FROM activity WHERE ($1::text[] IS NULL OR kind = ANY($1)) AND ($2::text IS NULL OR "user" = $2) AND ($3::int IS NULL OR market = $3)
       AND ($4::numeric IS NULL OR seq < $4) ORDER BY seq DESC LIMIT $5`,
      [kinds ?? null, user, market, cursor, limit + 1],
    );
    const page = (rows as Record<string, string | number | boolean | null>[]).slice(0, limit);
    const names = await o.store.usernames([...new Set(page.flatMap((r) => (r.user ? [String(r.user)] : [])))]);
    return c.json({
      items: page.map((r) => ({
        id: r.id,
        kind: r.kind,
        user: r.user,
        username: r.user ? (names.get(String(r.user)) ?? null) : null,
        market: r.market === null ? null : marketName(Number(r.market)),
        instrumentId: r.market,
        positionId: r.position_id,
        side: r.is_long === null ? null : r.is_long ? "long" : "short",
        leverage: r.leverage,
        notional: r.notional === null ? null : usd(big(r.notional as string)),
        price: r.price === null ? null : px(big(r.price as string)),
        amount: usd(big(r.amount as string)),
        unit: "USDG",
        at: Number(r.timestamp),
        tx: r.tx,
      })),
      next: rows.length > limit ? String(page.at(-1)!.seq) : null,
    });
  });
}
