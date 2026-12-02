/**
 * Data for the app's charts:
 *   GET /api/pnl/:user?window=                     realized PnL and equity over time for one wallet
 *   GET /api/volume?market=&interval=&from=&to=    opened notional per candle (volume bars under the price chart)
 *   GET /api/house                                 the house's exposure now: OI, leverage mix, liquidation map, shocks
 *   GET /api/stats/history?window=&interval=       protocol totals over time (house PnL, queue, fees, OI)
 * The same URL is answered from memory for a few seconds (these scan tables).
 */
import { isAddress } from "@solana/kit";

import { marketInfo, marketName, MARKETS } from "../../shared/config.js";
import { formatUnits, usd } from "../../shared/http.js";
import type { App, AppContext } from "../app.js";
import { big, type Db } from "../db.js";
import { exposure, fillBuckets, INTERVALS, MAX_BUCKETS, parseSeries, strict } from "../leaderboard/feeds.js";
import { WINDOWS, type Window } from "../leaderboard/rules.js";
import { maxNotionalOf, type ChainReads } from "./chain.js";

const px = (v: bigint) => formatUnits(v, 18);
const now = () => Math.floor(Date.now() / 1000);
const MAX_TIME = 4_102_444_800; // year 2100: keeps grid loops small
const marketIds = MARKETS.map((m) => m.id);

export function feedRoutes(app: App, o: { db: Db; chain: ChainReads; cacheMs?: number }) {
  const rows = async <T>(sql: string, params: unknown[] = []) => (await o.db.query(sql, params)).rows as T[];
  const invalid = (c: AppContext, message: string) => c.json({ code: "INVALID_REQUEST", message }, 400);
  const memo = new Map<string, { at: number; v: Promise<unknown> }>();
  const cached = (c: AppContext, fn: () => Promise<unknown>) => {
    const key = new URL(c.req.url).pathname + new URL(c.req.url).search;
    let hit = memo.get(key);
    if (!hit || Date.now() - hit.at > (o.cacheMs ?? 3_000)) {
      hit = { at: Date.now(), v: fn() };
      memo.set(key, hit);
      hit.v.catch(() => memo.delete(key));
      if (memo.size > 2_000) memo.delete(memo.keys().next().value!);
    }
    return hit.v.then((body) => c.json(body as object));
  };
  const firstEventAt = async () => Number((await rows<{ t: string | null }>(`SELECT MIN(timestamp) AS t FROM activity`))[0]?.t ?? now());

  app.get("/api/pnl/:user", async (c) => {
    const user = c.req.param("user");
    if (!isAddress(user)) return invalid(c, "Invalid wallet address.");
    const search = new URL(c.req.url).searchParams;
    const wrong = strict(search, ["window"]);
    if (wrong) return invalid(c, wrong.message);
    const window = (search.get("window") ?? "all") as Window;
    if (!Object.hasOwn(WINDOWS, window)) return invalid(c, `window must be one of: ${Object.keys(WINDOWS).join(", ")}.`);
    return cached(c, async () => {
      const from = WINDOWS[window] === 0 ? 0 : now() - WINDOWS[window];
      const MAX = 5_000;
      const [t, closed, moves] = await Promise.all([
        rows<{ realized_pnl: string; deposited: string; withdrawn: string }>(`SELECT realized_pnl, deposited, withdrawn FROM trader WHERE address = $1`, [user]),
        rows<{ at: string; pnl: string; id: string; market: number; status: string }>(
          `SELECT closed_at AS at, pnl, id, market, status FROM position WHERE "user" = $1 AND pnl IS NOT NULL AND closed_at >= $2 ORDER BY closed_at DESC, id DESC LIMIT ${MAX}`,
          [user, from],
        ),
        rows<{ at: string; kind: string; amount: string }>(`SELECT timestamp AS at, kind, amount FROM transfer WHERE "user" = $1 AND timestamp >= $2 ORDER BY timestamp DESC LIMIT ${MAX}`, [user, from]),
      ]);
      type Ev = { at: number; type: string; delta: bigint; pnl: boolean; positionId?: string; market?: string };
      const events: Ev[] = [
        ...closed.map((p) => ({ at: Number(p.at), type: p.status === "liquidated" ? "liquidation" : "close", delta: big(p.pnl), pnl: true, positionId: p.id, market: marketName(p.market) })),
        ...moves.map((m) => ({ at: Number(m.at), type: m.kind, delta: m.kind === "deposit" ? big(m.amount) : -big(m.amount), pnl: false })),
      ].sort((a, b) => a.at - b.at);
      // Values before the first event shown = today's totals minus what is shown (exact even if the list was capped).
      let realized = big(t[0]?.realized_pnl) - events.filter((e) => e.pnl).reduce((s, e) => s + e.delta, 0n);
      let net = big(t[0]?.deposited) - big(t[0]?.withdrawn) - events.filter((e) => !e.pnl).reduce((s, e) => s + e.delta, 0n);
      const start = { realizedPnl: usd(realized), netDeposits: usd(net), equity: usd(net + realized) };
      const points = events.map((e) => {
        if (e.pnl) realized += e.delta;
        else net += e.delta;
        return { at: e.at, type: e.type, delta: usd(e.delta), ...(e.positionId ? { positionId: e.positionId, market: e.market } : {}), realizedPnl: usd(realized), netDeposits: usd(net), equity: usd(net + realized) };
      });
      return { user, window, start, points, truncated: closed.length === MAX || moves.length === MAX };
    });
  });

  app.get("/api/volume", async (c) => {
    const search = new URL(c.req.url).searchParams;
    const wrong = strict(search, ["from", "interval", "market", "to"]);
    if (wrong) return invalid(c, wrong.message);
    const marketId = Number(search.get("market"));
    if (!search.has("market") || !marketIds.includes(marketId)) return invalid(c, `market must be one of: ${marketIds.join(", ")}.`);
    const intervals: Record<string, number> = { "1m": 60, ...INTERVALS };
    const interval = search.get("interval") ?? "";
    if (!Object.hasOwn(intervals, interval)) return invalid(c, `interval must be one of: ${Object.keys(intervals).join(", ")}.`);
    const step = intervals[interval]!;
    const from = Number(search.get("from"));
    if (!search.has("from") || !Number.isInteger(from) || from < 0 || from > MAX_TIME) return invalid(c, "from must be an integer (Unix seconds).");
    const rawTo = search.has("to") ? Number(search.get("to")) : now();
    if (!Number.isInteger(rawTo) || rawTo <= from || rawTo > MAX_TIME) return invalid(c, "to must be an integer greater than from (Unix seconds).");
    // Same grid as the price candles, never past the open candle, at most MAX_BUCKETS (the newest).
    const to = Math.floor(Math.min(rawTo, now() + step) / step) * step;
    const start = Math.floor(Math.max(from, to - (MAX_BUCKETS - 1) * step) / step) * step;
    return cached(c, async () => {
      const byT = new Map(
        (
          await rows<{ t: string; volume: string; trades: string }>(
            `SELECT (opened_at / $1) * $1 AS t, SUM(notional) AS volume, COUNT(*) AS trades FROM position WHERE market = $2 AND opened_at >= $3 AND opened_at < $4 GROUP BY 1`,
            [step, marketId, start, to + step],
          )
        ).map((r) => [Number(r.t), r]),
      );
      const candles = [];
      for (let t = start; t <= to && candles.length < MAX_BUCKETS; t += step) candles.push({ t, volume: usd(big(byT.get(t)?.volume)), trades: Number(byT.get(t)?.trades ?? 0) });
      return { market: marketId, name: marketName(marketId), interval, candles };
    });
  });

  app.get("/api/house", (c) =>
    cached(c, async () => {
      const [open, p, queuedRow, cfg, markets] = await Promise.all([
        rows<{ user: string; market: number; is_long: boolean; margin: string; leverage: number; notional: string; entry_price: string; liq_buffer_bps: number }>(
          `SELECT "user", market, is_long, margin, leverage, notional, entry_price, liq_buffer_bps FROM position WHERE status = 'open'`,
        ),
        rows<{ total_queued: string; trader_pnl: string; fees: string }>(`SELECT total_queued, trader_pnl, fees FROM protocol WHERE id = 1`),
        rows<{ n: string }>(`SELECT COUNT(*) AS n FROM queue_entry WHERE remaining > 0`),
        o.chain.config(),
        o.chain.markets(),
      ]);
      const bankroll = cfg.lpCash + cfg.sideBucket - cfg.totalQueued;
      return {
        bankroll: usd(bankroll > 0n ? bankroll : 0n),
        lpCash: usd(cfg.lpCash),
        queue: usd(big(p[0]?.total_queued)),
        queuedPayouts: Number(queuedRow[0]?.n ?? 0),
        housePnl: usd(-big(p[0]?.trader_pnl)),
        fees: usd(big(p[0]?.fees)),
        paused: cfg.tradingPaused,
        positions: open.length,
        margin: usd(open.reduce((s, r) => s + big(r.margin), 0n)),
        markets: marketIds.map((id) => {
          const m = markets.get(id);
          const price = o.chain.markPrice(marketInfo(id)!.feedId);
          const list = open
            .filter((r) => r.market === id)
            .map((r) => ({ user: r.user, instrumentId: r.market, isLong: r.is_long, margin: big(r.margin), leverage: r.leverage, notional: big(r.notional), entryPrice: big(r.entry_price), liqBufferBps: r.liq_buffer_bps }));
          return {
            instrumentId: id,
            name: marketName(id),
            price: price === undefined ? null : px(price),
            longOiCap: m ? usd(m.risk.longOiCap) : null,
            shortOiCap: m ? usd(m.risk.shortOiCap) : null,
            maxNotional: m ? usd(maxNotionalOf(m)) : null,
            ...exposure(list, price, m?.config.liqBufferBps),
          };
        }),
      };
    }),
  );

  app.get("/api/stats/history", async (c) => {
    const search = new URL(c.req.url).searchParams;
    const wrong = strict(search, ["interval", "window"]);
    if (wrong) return invalid(c, wrong.message);
    const q = parseSeries(search, await firstEventAt());
    if (!q.ok) return invalid(c, q.message);
    const { from, to, step } = q;
    return cached(c, async () => {
      type P = { trader_pnl: string; fees: string; total_queued: string; deposits: string; withdrawals: string; rewards_pushed: string; volume: string; open: number; long_oi: string; short_oi: string };
      // Last point per bucket (DISTINCT ON), plus the last one before the window as the starting value.
      const [inside, before] = await Promise.all([
        rows<P & { t: string }>(`SELECT DISTINCT ON (timestamp / $1) (timestamp / $1) * $1 AS t, * FROM protocol_point WHERE timestamp >= $2 AND timestamp < $3 ORDER BY timestamp / $1, seq DESC`, [step, from, to + step]),
        rows<P>(`SELECT * FROM protocol_point WHERE timestamp < $1 ORDER BY seq DESC LIMIT 1`, [from]),
      ]);
      const series = fillBuckets<P>(inside.map((r) => ({ t: Number(r.t), v: r })).sort((a, b) => a.t - b.t), from, to, step, before[0] ?? null);
      const markets = await Promise.all(
        marketIds.map(async (id) => {
          type M = { long_oi: string; short_oi: string };
          const [mrows, mb] = await Promise.all([
            rows<M & { t: string }>(
              `SELECT DISTINCT ON (timestamp / $1) (timestamp / $1) * $1 AS t, long_oi, short_oi FROM market_point WHERE market = $2 AND timestamp >= $3 AND timestamp < $4 ORDER BY timestamp / $1, seq DESC`,
              [step, id, from, to + step],
            ),
            rows<M>(`SELECT long_oi, short_oi FROM market_point WHERE market = $1 AND timestamp < $2 ORDER BY seq DESC LIMIT 1`, [id, from]),
          ]);
          const filled = fillBuckets<M>(mrows.map((r) => ({ t: Number(r.t), v: r })).sort((a, b) => a.t - b.t), from, to, step, mb[0] ?? null);
          return { instrumentId: id, name: marketName(id), points: filled.map(({ t, v }) => ({ t, longOi: usd(big(v?.long_oi)), shortOi: usd(big(v?.short_oi)) })) };
        }),
      );
      return {
        window: q.window,
        interval: q.interval,
        points: series.map(({ t, v }) => ({
          t,
          housePnl: usd(-big(v?.trader_pnl)),
          fees: usd(big(v?.fees)),
          queue: usd(big(v?.total_queued)),
          deposits: usd(big(v?.deposits)),
          withdrawals: usd(big(v?.withdrawals)),
          stakerRewards: usd(big(v?.rewards_pushed)),
          volume: usd(big(v?.volume)),
          open: v?.open ?? 0,
          longOi: usd(big(v?.long_oi)),
          shortOi: usd(big(v?.short_oi)),
        })),
        markets,
      };
    });
  });
}
