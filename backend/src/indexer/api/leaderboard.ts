/**
 * Leaderboard v2:
 *   GET /api/leaderboard/positions?window=                              top closed positions by PnL in the window
 *   GET /api/leaderboard/accounts?page=&q=&sortDir=&sortKey=&window=    ranked accounts, 25 per page
 *   GET /api/leaderboard/models?window=                                 results per AI model behind the agents
 * Computed from the index on request, kept a couple of seconds per window (many viewers cost one computation), served
 * with a short Cache-Control and an ETag.
 */
import { createHash } from "node:crypto";

import { marketInfo, marketName } from "../../shared/config.js";
import { formatUnits, usd } from "../../shared/http.js";
import type { App, AppContext } from "../app.js";
import { big, type Db } from "../db.js";
import { assignRanks, estimatePnl, matches, PAGE_SIZE, parseAccountsQuery, parsePositionsQuery, roiBps, sortAccounts, TOP_POSITIONS, winRateBps, WINDOWS, type AccountRow, type Window } from "../leaderboard/rules.js";
import type { Store } from "../store.js";
import type { ChainReads } from "./chain.js";

const px = (v: bigint) => formatUnits(v, 18);
const pct = (bps: bigint | number | null) => (bps === null ? null : Number(bps) / 100);
const since = (w: Window) => (WINDOWS[w] === 0 ? 0 : Math.floor(Date.now() / 1000) - WINDOWS[w]);

export type BotResolver = (wallets: string[]) => Promise<Map<string, { id: string; image: string } | null>>;

export function leaderboardRoutes(app: App, o: { db: Db; store: Store; chain: ChainReads; botsOf: BotResolver; minTrades: number; cacheMs?: number }) {
  const memo = new Map<string, { at: number; v: Promise<unknown> }>();
  function remember<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < (o.cacheMs ?? 2_000)) return hit.v as Promise<T>;
    const v = fn();
    memo.set(key, { at: Date.now(), v });
    v.catch(() => memo.delete(key));
    return v;
  }
  const rows = async <T>(sql: string, params: unknown[] = []) => (await o.db.query(sql, params)).rows as T[];
  const markPrice = (id: number) => o.chain.markPrice(marketInfo(id)?.feedId ?? "");

  app.get("/api/leaderboard/positions", async (c) => {
    const query = parsePositionsQuery(new URL(c.req.url).searchParams);
    if (!query.ok) return c.json({ code: "INVALID_REQUEST", message: query.message }, 400);
    const body = await remember(`positions:${query.window}`, async () => {
      type P = { id: string; user: string; market: number; is_long: boolean; leverage: number; margin: string; notional: string; entry_price: string; exit_price: string; pnl: string; status: string; opened_at: string; closed_at: string };
      const top = await rows<P>(`SELECT * FROM position WHERE pnl IS NOT NULL AND closed_at >= $1 ORDER BY pnl DESC, closed_at DESC LIMIT ${TOP_POSITIONS}`, [since(query.window)]);
      const n = await o.store.usernames([...new Set(top.map((p) => p.user))]);
      return {
        window: query.window,
        positions: top.map((p, i) => ({
          rank: i + 1,
          id: p.id,
          user: p.user,
          username: n.get(p.user) ?? null,
          market: marketName(p.market),
          instrumentId: p.market,
          side: p.is_long ? "long" : "short",
          leverage: p.leverage,
          margin: usd(big(p.margin)),
          notional: usd(big(p.notional)),
          entryPrice: px(big(p.entry_price)),
          exitPrice: px(big(p.exit_price)),
          pnl: usd(big(p.pnl)),
          roi: pct(roiBps(big(p.pnl), big(p.margin))),
          liquidated: p.status === "liquidated",
          openedAt: Number(p.opened_at),
          closedAt: Number(p.closed_at),
        })),
      };
    });
    return cachedJson(c, body);
  });

  /** Every account active in the window, with its metrics and rank (before search, sort and paging). */
  const accounts = (window: Window) =>
    remember(`accounts:${window}`, async () => {
      const from = since(window);
      const [closed, opened, open, queued, keys] = await Promise.all([
        rows<{ user: string; pnl: string; margin: string; trades: string; wins: string; liquidations: string; points: string; gross: string }>(
          `SELECT "user", SUM(pnl) AS pnl, SUM(margin) AS margin, COUNT(*) AS trades, COUNT(*) FILTER (WHERE pnl > 0) AS wins,
             COUNT(*) FILTER (WHERE status = 'liquidated') AS liquidations, SUM(points) + SUM(bonus_points) AS points,
             COALESCE(SUM(pnl) FILTER (WHERE pnl > 0), 0) AS gross
           FROM position WHERE pnl IS NOT NULL AND closed_at >= $1 GROUP BY "user"`,
          [from],
        ),
        rows<{ user: string; volume: string }>(`SELECT "user", SUM(notional) AS volume FROM position WHERE opened_at >= $1 GROUP BY "user"`, [from]),
        rows<{ user: string; market: number; is_long: boolean; margin: string; notional: string; entry_price: string }>(`SELECT "user", market, is_long, margin, notional, entry_price FROM position WHERE status = 'open'`),
        rows<{ user: string; remaining: string }>(`SELECT "user", SUM(remaining) AS remaining FROM queue_entry WHERE remaining > 0 GROUP BY "user"`),
        o.store.agents(),
      ]);
      const users = [...new Set([...closed.map((r) => r.user), ...opened.map((r) => r.user)])];
      const [traders, names, agentRows] = await Promise.all([
        users.length ? rows<{ address: string; realized_pnl: string; rewards: string; last_active: string }>(`SELECT address, realized_pnl, rewards, last_active FROM trader WHERE address = ANY($1)`, [users]) : [],
        o.store.usernames(users),
        keys.length
          ? rows<{ user: string; signer: string; pnl: string | null; trades: string; profit: string; volume: string }>(
              `SELECT "user", signer,
                 SUM(pnl) FILTER (WHERE pnl IS NOT NULL AND closed_at >= $1) AS pnl,
                 COUNT(*) FILTER (WHERE pnl IS NOT NULL AND closed_at >= $1) AS trades,
                 COALESCE(SUM(pnl) FILTER (WHERE pnl > 0 AND closed_at >= $1), 0) AS profit,
                 COALESCE(SUM(notional) FILTER (WHERE opened_at >= $1), 0) AS volume
               FROM position WHERE signer = ANY($2) GROUP BY "user", signer`,
              [from, keys.map((k) => k.key)],
            )
          : [],
      ]);
      // Agent results: only positions a wallet's OWN agent key opened.
      const ownerOf = new Map(keys.map((k) => [k.key, k.wallet]));
      const agentOf = new Map(keys.map((k) => [k.wallet, { model: k.model, name: k.name }])); // latest registered wins
      const ag = new Map<string, { pnl: bigint; profit: bigint; trades: number; volume: bigint }>();
      const keyPnl = new Map<string, { pnl: bigint; trades: number }>();
      for (const r of agentRows) {
        if (ownerOf.get(r.signer) !== r.user) continue;
        const g = ag.get(r.user) ?? { pnl: 0n, profit: 0n, trades: 0, volume: 0n };
        ag.set(r.user, { pnl: g.pnl + big(r.pnl), profit: g.profit + big(r.profit), trades: g.trades + Number(r.trades), volume: g.volume + big(r.volume) });
        keyPnl.set(r.signer, { pnl: big(r.pnl), trades: Number(r.trades) });
      }
      const agentsOf = new Map<string, { model: string; name: string; pnl: bigint; trades: number }[]>();
      for (const k of keys) agentsOf.set(k.wallet, [...(agentsOf.get(k.wallet) ?? []), { model: k.model, name: k.name, ...(keyPnl.get(k.key) ?? { pnl: 0n, trades: 0 }) }]);
      for (const list of agentsOf.values()) list.sort((a, b) => (b.pnl === a.pnl ? b.trades - a.trades : b.pnl > a.pnl ? 1 : -1));

      const by = <T extends { user: string }>(list: T[]) => new Map(list.map((r) => [r.user, r]));
      const closedBy = by(closed);
      const openedBy = by(opened);
      const queuedBy = by(queued);
      const traderBy = new Map(traders.map((t) => [t.address, t]));
      const openBy = new Map<string, typeof open>();
      for (const p of open) openBy.set(p.user, [...(openBy.get(p.user) ?? []), p]);

      const list: AccountRow[] = users.map((user) => {
        const cl = closedBy.get(user);
        const t = traderBy.get(user);
        const mine = openBy.get(user) ?? [];
        let unrealized: bigint | null = 0n;
        for (const p of mine) {
          const price = markPrice(p.market);
          if (price === undefined) {
            unrealized = null;
            break;
          }
          unrealized += estimatePnl({ isLong: p.is_long, margin: big(p.margin), notional: big(p.notional), entryPrice: big(p.entry_price) }, price);
        }
        const pnl = big(cl?.pnl);
        const a = ag.get(user);
        return {
          user,
          username: names.get(user) ?? null,
          pnl,
          closedMargin: big(cl?.margin),
          trades: Number(cl?.trades ?? 0),
          wins: Number(cl?.wins ?? 0),
          liquidations: Number(cl?.liquidations ?? 0),
          volume: big(openedBy.get(user)?.volume),
          points: big(cl?.points),
          agentPnl: a?.pnl ?? 0n,
          humanPnl: pnl - (a?.pnl ?? 0n),
          agent: agentOf.get(user) ?? null,
          agents: (agentsOf.get(user) ?? []).map((x) => ({ model: x.model, name: x.name, pnl: usd(x.pnl), trades: x.trades })),
          agentTrades: a?.trades ?? 0,
          agentVolume: a?.volume ?? 0n,
          agentProfit: a?.profit ?? 0n,
          grossProfit: big(cl?.gross),
          realizedPnl: big(t?.realized_pnl),
          unrealizedPnl: unrealized,
          openNotional: mine.reduce((s, p) => s + big(p.notional), 0n),
          queued: big(queuedBy.get(user)?.remaining),
          rewards: big(t?.rewards),
          lastActive: Number(t?.last_active ?? 0),
          rank: null,
        };
      });
      assignRanks(list, o.minTrades);
      const total = (f: (r: AccountRow) => bigint) => list.reduce((s, r) => s + f(r), 0n);
      return {
        rows: list,
        summary: {
          accounts: list.length,
          ranked: list.filter((r) => r.rank !== null).length,
          trades: list.reduce((s, r) => s + r.trades, 0),
          volume: usd(total((r) => r.volume)),
          points: total((r) => r.points).toString(),
          agentPnl: usd(total((r) => r.agentPnl)),
          humanPnl: usd(total((r) => r.humanPnl)),
          agentProfit: usd(total((r) => r.agentProfit)),
          humanProfit: usd(total((r) => r.grossProfit - r.agentProfit)),
          agents: list.filter((r) => r.agent).length,
          pnl: usd(total((r) => r.pnl)),
          openNotional: usd(open.reduce((s, p) => s + big(p.notional), 0n)),
          queued: usd(queued.reduce((s, r) => s + big(r.remaining), 0n)),
        },
      };
    });

  app.get("/api/leaderboard/accounts", async (c) => {
    const query = parseAccountsQuery(new URL(c.req.url).searchParams);
    if (!query.ok) return c.json({ code: "INVALID_REQUEST", message: query.message }, 400);
    const { rows: list, summary } = await accounts(query.window);
    const found = sortAccounts(list.filter((r) => matches(r, query.q)), query.sortKey, query.sortDir);
    const page = found.slice(query.page * PAGE_SIZE, (query.page + 1) * PAGE_SIZE);
    const bots = await o.botsOf(page.map((r) => r.user)).catch(() => new Map<string, { id: string; image: string } | null>());
    return cachedJson(c, {
      window: query.window,
      count: found.length,
      summary,
      accounts: page.map((r) => ({
        rank: r.rank,
        user: r.user,
        username: r.username,
        pnl: usd(r.pnl),
        roi: pct(roiBps(r.pnl, r.closedMargin)),
        trades: r.trades,
        wins: r.wins,
        winRate: pct(winRateBps(r.wins, r.trades)),
        won: usd(r.grossProfit),
        liquidations: r.liquidations,
        margin: usd(r.closedMargin),
        volume: usd(r.volume),
        points: r.points.toString(),
        agentPnl: usd(r.agentPnl),
        humanPnl: usd(r.humanPnl),
        agentTrades: r.agentTrades,
        agentVolume: usd(r.agentVolume),
        agent: r.agent,
        agents: r.agents,
        bot: bots.get(r.user) ?? null,
        realizedPnl: usd(r.realizedPnl),
        unrealizedPnl: r.unrealizedPnl === null ? null : usd(r.unrealizedPnl),
        openNotional: usd(r.openNotional),
        queued: usd(r.queued),
        rewards: usd(r.rewards),
        lastActive: r.lastActive,
      })),
      pageInfo: { page: query.page, pageSize: PAGE_SIZE, totalPages: Math.max(1, Math.ceil(found.length / PAGE_SIZE)) },
    });
  });

  app.get("/api/leaderboard/models", async (c) => {
    const window = (c.req.query("window") ?? "all") as Window;
    if (!Object.hasOwn(WINDOWS, window)) return c.json({ code: "INVALID_REQUEST", message: `window must be one of: ${Object.keys(WINDOWS).join(", ")}.` }, 400);
    const body = await remember(`models:${window}`, async () => {
      const keys = await o.store.agents();
      const byKey = new Map(keys.map((k) => [k.key, k]));
      type M = { model: string; agents: Set<string>; trades: number; wins: number; pnl: bigint; profit: bigint; margin: bigint; volume: bigint; best: { name: string; user: string; pnl: bigint } | null };
      const out = new Map<string, M>();
      for (const k of keys) {
        const m = out.get(k.model) ?? { model: k.model, agents: new Set(), trades: 0, wins: 0, pnl: 0n, profit: 0n, margin: 0n, volume: 0n, best: null };
        m.agents.add(k.key);
        out.set(k.model, m);
      }
      const stats = keys.length
        ? await rows<{ user: string; signer: string; pnl: string; margin: string; volume: string; trades: string; wins: string; profit: string }>(
            `SELECT "user", signer, SUM(pnl) AS pnl, SUM(margin) AS margin, SUM(notional) AS volume, COUNT(*) AS trades,
               COUNT(*) FILTER (WHERE pnl > 0) AS wins, COALESCE(SUM(pnl) FILTER (WHERE pnl > 0), 0) AS profit
             FROM position WHERE pnl IS NOT NULL AND closed_at >= $1 AND signer = ANY($2) GROUP BY "user", signer`,
            [since(window), keys.map((k) => k.key)],
          )
        : [];
      for (const r of stats) {
        const k = byKey.get(r.signer);
        if (!k || k.wallet !== r.user) continue; // only a wallet's own agents
        const m = out.get(k.model)!;
        const pnl = big(r.pnl);
        m.trades += Number(r.trades);
        m.wins += Number(r.wins);
        m.pnl += pnl;
        m.profit += big(r.profit);
        m.margin += big(r.margin);
        m.volume += big(r.volume);
        if (!m.best || pnl > m.best.pnl) m.best = { name: k.name, user: r.user, pnl };
      }
      const models = [...out.values()]
        .map((m) => ({
          model: m.model,
          agents: m.agents.size,
          trades: m.trades,
          winRate: m.trades ? Math.round((m.wins / m.trades) * 1000) / 10 : null,
          pnl: usd(m.pnl),
          profit: usd(m.profit),
          roi: m.margin > 0n ? Number((m.pnl * 10_000n) / m.margin) / 100 : null,
          volume: usd(m.volume),
          best: m.best && m.best.pnl > 0n ? { name: m.best.name, user: m.best.user, pnl: usd(m.best.pnl) } : null,
        }))
        .sort((a, b) => (b.trades ? 1 : 0) - (a.trades ? 1 : 0) || Number(b.pnl) - Number(a.pnl));
      return { window, models };
    });
    return cachedJson(c, body);
  });
}

/** JSON with a 1 s public cache and an ETag; 304 when the client already has this exact body. */
function cachedJson(c: AppContext, body: unknown) {
  const text = JSON.stringify(body);
  const etag = `"lb-${createHash("sha1").update(text).digest("base64url").slice(0, 16)}"`;
  c.header("cache-control", "public, max-age=1, must-revalidate");
  c.header("etag", etag);
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  return c.body(text, 200, { "content-type": "application/json" });
}
