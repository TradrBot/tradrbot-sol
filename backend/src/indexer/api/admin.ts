/**
 * Admin dashboard API: only the team's wallets (ADMIN_WALLETS, comma-separated base58) get in.
 *   POST /api/admin/session  { wallet, issuedAt, signature }  the wallet's `signMessage` of adminMessage → a 12 h token
 *   GET  /api/admin/metrics?range=24h|7d|30d|1y|all          revenue and where it comes from, users, volume, money,
 *                                                                and a series over the range (Authorization: Bearer <token>)
 *   POST /api/admin/features { name, on }                       flips a launch switch (features.ts)
 * Tokens are an HMAC of wallet + expiry with ADMIN_SECRET (or a random secret per process: a restart signs everyone out).
 *
 * Where TradrBot's money comes from (the program):
 * - Trading fees (of a win, of a loss, of a liquidated margin, and the hold fee): half to the team (dev_fee_accrued),
 *   half to the points pool (weekly USDG rounds).
 * - Activation: `activation_fee` on each wallet's first deposit, all to the team.
 * - Agent trade packs: paid from the trading balance to the treasury.
 * - The pool's P&L (traders' losses minus their wins) is not cash we take: it stays in the pool and pays future winners.
 * Costs we track: the AI's thinking (OpenRouter, per agent decision). Fees and rent are paid by the relayer and not counted here.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { isAddress } from "@solana/kit";

import { cluster, marketName } from "../../shared/config.js";
import { RateLimiter } from "../../shared/http.js";
import { safeError } from "../../shared/process.js";
import { ipOf, type App, type AppContext } from "../app.js";
import { big, type Db } from "../db.js";
import { FEATURES, type Feature, type Features } from "../features.js";
import { adminMessage, verifyMessage } from "../messages.js";
import type { Store } from "../store.js";
import type { ChainReads } from "./chain.js";

const TOKEN_HOURS = 12;
const RANGES = ["24h", "7d", "30d", "1y", "all"] as const;
type Range = (typeof RANGES)[number];
const DAY = 86_400;
const usd = (v: bigint) => Number(v) / 1e6;

/** The OpenRouter account's totals (USD), from its API with the runner's key. Null without a key or if it doesn't answer. */
let openRouterCache: { at: number; v: { credits: number; usage: number } | null } | null = null;
async function openRouterAccount() {
  if (openRouterCache && Date.now() - openRouterCache.at < 60_000) return openRouterCache.v;
  const key = process.env.OPENROUTER_API_KEY;
  let v: { credits: number; usage: number } | null = null;
  if (key) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/credits", { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8_000) });
      const body = (await res.json()) as { data?: { total_credits?: number; total_usage?: number } };
      if (res.ok && body.data) v = { credits: Number(body.data.total_credits ?? 0), usage: Number(body.data.total_usage ?? 0) };
    } catch {
      v = null;
    }
  }
  openRouterCache = { at: Date.now(), v };
  return v;
}

// The other services' health pages (each answers { ok, problems?, sol? }). Same machine by default; override per env.
const SERVICES = [
  { id: "relayer", name: "Trading engine", what: "co-signs every trade, deposit and withdrawal", url: process.env.RELAYER_HEALTH_URL ?? "http://localhost:8091/health" },
  { id: "prices", name: "Prices", what: "live prices from Pyth", url: process.env.PRICES_HEALTH_URL ?? "http://localhost:8090/health" },
  { id: "keepers", name: "Keepers", what: "liquidations, queue payouts, NFTs, points yield", url: process.env.KEEPERS_HEALTH_URL ?? "http://localhost:8092/health" },
];
async function serviceHealth() {
  return Promise.all(SERVICES.map(async (x) => {
    try {
      const res = await fetch(x.url, { signal: AbortSignal.timeout(4_000) });
      const body = (await res.json()) as { ok?: boolean; problems?: string[]; sol?: number | null };
      return { id: x.id, name: x.name, what: x.what, up: true, ok: body.ok !== false && res.ok, problems: body.problems ?? [], sol: body.sol ?? null };
    } catch {
      return { id: x.id, name: x.name, what: x.what, up: false, ok: false, problems: ["not answering"], sol: null };
    }
  }));
}

/** Admin tokens (HMAC, 12 h) for the team's wallets; one instance per process, shared by every admin route. */
export function createAdminAuth() {
  const admins = new Set<string>((process.env.ADMIN_WALLETS ?? "").split(",").map((s) => s.trim()).filter((s) => isAddress(s)));
  const secret = process.env.ADMIN_SECRET || randomBytes(32).toString("hex");
  const sign = (wallet: string, exp: number) => createHmac("sha256", secret).update(`${wallet}|${exp}`).digest("hex");
  /** The admin's wallet when the request carries a valid, unexpired token from an allowed wallet. */
  function who(header: string | undefined) {
    const [wallet, exp, mac] = (header ?? "").replace(/^Bearer /, "").split(".");
    if (!wallet || !exp || !mac || !admins.has(wallet) || Number(exp) < Date.now() / 1000) return null;
    const want = Buffer.from(sign(wallet, Number(exp)), "hex");
    const got = Buffer.from(mac, "hex");
    return want.length === got.length && timingSafeEqual(want, got) ? wallet : null;
  }
  return { admins, sign, who };
}
export type AdminAuth = ReturnType<typeof createAdminAuth>;

export function adminRoutes(app: App, o: { db: Db; store: Store; features: Features; chain: ChainReads; auth: AdminAuth }) {
  const { admins, sign, who } = o.auth;
  const limit = new RateLimiter(10, 0.2);
  const bad = (c: AppContext, code: string, message: string, status: 400 | 401 | 403 | 410 | 429 | 500 = 400) => c.json({ code, message }, status);

  app.post("/api/admin/session", async (c) => {
    if (!limit.allow(ipOf(c))) return bad(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.", 429);
    const b = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const wallet = String(b.wallet ?? "");
    const issuedAt = Number(b.issuedAt);
    if (!isAddress(wallet) || !Number.isInteger(issuedAt)) return bad(c, "INVALID_REQUEST", "Invalid request.");
    if (Math.abs(Date.now() / 1000 - issuedAt) > 600) return bad(c, "CHALLENGE_EXPIRED", "This signature has expired. Sign again.", 410);
    if (!admins.has(wallet)) return bad(c, "FORBIDDEN", "This wallet is not on the team.", 403);
    if (!(await verifyMessage(wallet, adminMessage(wallet, issuedAt, cluster()), b.signature))) {
      return bad(c, "INVALID_SIGNATURE", "The signature does not belong to this wallet.", 401);
    }
    const exp = Math.floor(Date.now() / 1000) + TOKEN_HOURS * 3600;
    return c.json({ token: `${wallet}.${exp}.${sign(wallet, exp)}`, expiresAt: exp });
  });

  app.post("/api/admin/features", async (c) => {
    if (!who(c.req.header("authorization"))) return bad(c, "UNAUTHORIZED", "Sign in again.", 401);
    const b = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const name = String(b.name ?? "") as Feature;
    if (!FEATURES.includes(name) || typeof b.on !== "boolean") return bad(c, "INVALID_REQUEST", "Unknown switch.");
    await o.store.setFeature(name, b.on);
    o.features.forget();
    return c.json(await o.features.all());
  });

  app.get("/api/admin/metrics", async (c) => {
    if (!who(c.req.header("authorization"))) return bad(c, "UNAUTHORIZED", "Sign in again.", 401);
    try {
      const range = (RANGES as readonly string[]).includes(c.req.query("range") ?? "") ? (c.req.query("range") as Range) : "30d";
      return c.json(await metrics(range));
    } catch (e) {
      console.error(`[admin] metrics: ${safeError(e)}`);
      return bad(c, "INTERNAL_ERROR", "Could not load the numbers. Try again in a moment.", 500);
    }
  });

  async function metrics(range: Range) {
    const now = Math.floor(Date.now() / 1000);
    const rows = async <T>(sql: string, params: unknown[] = []) => (await o.db.query(sql, params)).rows as T[];
    const cfg = await o.chain.config();
    const [protoRows, positionRows, transferRows, traderRows, sessions, pushes, devQueue, rewards, offchain, agentKeys, features] = await Promise.all([
      rows<Record<string, string>>(`SELECT * FROM protocol WHERE id = 1`),
      rows<{ user: string; market: number; notional: string; fee: string | null; pnl: string | null; opened_at: string; closed_at: string | null; signer: string | null; status: string }>(
        `SELECT "user", market, notional, fee, pnl, opened_at, closed_at, signer, status FROM position`,
      ),
      rows<{ user: string; kind: string; amount: string; activation_fee: string | null; timestamp: string }>(`SELECT "user", kind, amount, activation_fee, timestamp FROM transfer`),
      rows<{ address: string; trades: number; open: number; first_seen: string; last_active: string }>(`SELECT address, trades, open, first_seen, last_active FROM trader`),
      rows<{ user: string; at: string }>(`SELECT "user", registered_at AS at FROM session_key`),
      rows<{ amount: string; at: string }>(`SELECT amount, timestamp AS at FROM activity WHERE kind = 'distribution'`),
      // The team's share of win fees that joined the payout queue, and what of it was paid.
      rows<{ kind: string; amount: string }>(`SELECT kind, amount FROM activity WHERE "user" = $1 AND kind IN ('queued', 'queuePaid')`, [cfg.devFeeRecipient]),
      rows<{ amount: string }>(`SELECT amount FROM reward`),
      o.store.adminCounts(),
      o.store.agents(),
      o.features.all(),
    ]);
    const p0 = protoRows[0] ?? {};
    const proto = { fees: big(p0.fees), traderPnl: big(p0.trader_pnl), volume: big(p0.volume), deposits: big(p0.deposits), withdrawals: big(p0.withdrawals) };
    const positions = positionRows.map((p) => ({ user: p.user, market: p.market, notional: big(p.notional), fee: p.fee === null ? null : big(p.fee), pnl: p.pnl === null ? null : big(p.pnl), openedAt: big(p.opened_at), closedAt: p.closed_at === null ? null : big(p.closed_at), signer: p.signer, status: p.status }));
    const transfers = transferRows.map((t) => ({ user: t.user, kind: t.kind, amount: big(t.amount), activationFee: t.activation_fee === null ? null : big(t.activation_fee), at: big(t.timestamp) }));
    const traders = traderRows.map((t) => ({ address: t.address, trades: t.trades, open: t.open, firstSeen: big(t.first_seen), lastActive: big(t.last_active) }));
    const [openRouter, services, agentErrors] = await Promise.all([openRouterAccount(), serviceHealth(), o.store.agentErrors()]);
    const { totalBalances, totalMargin, lpCash, sideBucket, totalQueued, devFeeAccrued, stakerFeeAccrued } = cfg;
    const agentKey = new Set(agentKeys.map((a) => a.key));

    // ---- revenue: where every dollar comes from
    const fees = proto.fees;
    const teamFees = fees - fees / 2n; // the program rounds the points pool's half down
    const holdersFees = fees / 2n;
    const deposits = transfers.filter((t) => t.kind === "deposit");
    const activation = deposits.reduce((s, t) => s + (t.activationFee ?? 0n), 0n);
    const feeByKind = { win: 0n, loss: 0n, liquidation: 0n };
    for (const p of positions) {
      if (!p.fee) continue;
      if (p.status === "liquidated") feeByKind.liquidation += p.fee;
      else if ((p.pnl ?? 0n) > 0n) feeByKind.win += p.fee;
      else feeByKind.loss += p.fee;
    }
    const paidToHolders = rewards.reduce((s, x) => s + big(x.amount), 0n);
    const feesQueued = devQueue.filter((x) => x.kind === "queued").reduce((s, x) => s + big(x.amount), 0n);
    const feesQueuePaid = devQueue.filter((x) => x.kind === "queuePaid").reduce((s, x) => s + big(x.amount), 0n);
    const pushedToHolders = pushes.reduce((s, x) => s + big(x.amount), 0n);
    const revenue = {
      teamTotal: usd(teamFees + feesQueued + activation) + offchain.packs.usd,
      net: usd(teamFees + feesQueued + activation) + offchain.packs.usd - (openRouter?.usage ?? offchain.ai.usd),
      sources: [
        { id: "fees", label: "Trading fees (our half)", usd: usd(teamFees + feesQueued), detail: "Fees on every win, loss, liquidated margin and hold. Half is ours.", waiting: usd(feesQueued - feesQueuePaid) },
        { id: "activation", label: "Activation fees", usd: usd(activation), detail: `${usd(cfg.limits.activationFee)} USDG on each wallet's first deposit · ${deposits.filter((t) => (t.activationFee ?? 0n) > 0n).length} wallets` },
        { id: "packs", label: "Agent trade packs", usd: offchain.packs.usd, detail: `${offchain.packs.sold} packs sold to ${offchain.packs.buyers} wallets · ${offchain.packs.trades} trades` },
      ],
      costs: [{ id: "ai", label: "AI thinking (OpenRouter)", usd: openRouter?.usage ?? offchain.ai.usd, decisions: offchain.ai.decisions, detail: openRouter ? `OpenRouter account total · ${offchain.ai.decisions} agent decisions, ${offchain.ai.trades} trades` : `${offchain.ai.decisions} agent decisions · ${offchain.ai.trades} trades` }],
      fees: { total: usd(fees), team: usd(teamFees), holders: usd(holdersFees), byKind: { win: usd(feeByKind.win), loss: usd(feeByKind.loss), liquidation: usd(feeByKind.liquidation) } },
      holders: { pushed: usd(pushedToHolders), paid: usd(paidToHolders) },
      unclaimed: { team: usd(devFeeAccrued), holders: usd(stakerFeeAccrued) },
      pool: { pnl: usd(-(proto.traderPnl ?? 0n)), note: "Traders' losses minus their wins. It stays in the pool to pay future winners: not cash we take." },
    };

    // ---- AI: what users paid for it (packs) vs what OpenRouter charged us
    const usedTrades = offchain.ai.trades;
    const ai = {
      paid: offchain.packs.usd, // trade packs: the money meant for the AI
      tradesSold: offchain.packs.trades,
      tradesUsed: usedTrades,
      tradesLeft: offchain.tradesLeft,
      logged: offchain.ai.usd, // the cost of every logged decision
      decisions: offchain.ai.decisions,
      account: openRouter ? { spent: openRouter.usage, credits: openRouter.credits, left: openRouter.credits - openRouter.usage } : null,
      // What we really spent: the account when we can read it (it also counts failed calls), else the logged decisions.
      spent: openRouter?.usage ?? offchain.ai.usd,
      perDecision: offchain.ai.decisions ? offchain.ai.usd / offchain.ai.decisions : null,
      perTrade: usedTrades ? offchain.ai.usd / usedTrades : null,
      pricePerTrade: offchain.packs.trades ? offchain.packs.usd / offchain.packs.trades : null,
    };

    // ---- users
    const depositors = new Set(deposits.map((t) => t.user));
    const traded = new Set(positions.map((p) => p.user));
    const humanTraders = new Set(positions.filter((p) => !p.signer || !agentKey.has(p.signer)).map((p) => p.user));
    const users = {
      wallets: traders.length,
      deposited: depositors.size,
      traded: traded.size,
      active24h: traders.filter((t) => Number(t.lastActive) > now - DAY).length,
      active7d: traders.filter((t) => Number(t.lastActive) > now - 7 * DAY).length,
      new24h: traders.filter((t) => Number(t.firstSeen) > now - DAY).length,
      new7d: traders.filter((t) => Number(t.firstSeen) > now - 7 * DAY).length,
      usernames: offchain.usernames,
      referrals: offchain.referrals,
      depositedNoTrade: [...depositors].filter((u) => !traded.has(u)).length,
      humanTraders: humanTraders.size,
      sessions: { total: sessions.length, last24h: sessions.filter((s) => Number(s.at) > now - DAY).length, wallets: new Set(sessions.map((s) => s.user)).size },
      agents: { launched: offchain.hostedAgents, running: offchain.hostedRunning, keys: offchain.agentKeys },
    };

    // ---- where people get stuck: each step of the way, and the signals that something is off
    const tradesOf = new Map<string, number>();
    const firstOf = new Map<string, (typeof positions)[number]>();
    for (const p of positions) {
      tradesOf.set(p.user, (tradesOf.get(p.user) ?? 0) + 1);
      const f = firstOf.get(p.user);
      if (!f || p.openedAt < f.openedAt) firstOf.set(p.user, p);
    }
    const oneClick = new Set<string>(sessions.map((x) => x.user));
    const lastActive = new Map<string, number>(traders.map((t) => [t.address, Number(t.lastActive)]));
    const moved = new Map<string, { in: bigint; out: bigint }>();
    for (const t of transfers) {
      const x = moved.get(t.user) ?? { in: 0n, out: 0n };
      if (t.kind === "deposit") x.in += t.amount;
      else x.out += t.amount;
      moved.set(t.user, x);
    }
    const withdrewAll = [...moved.values()].filter((x) => x.in > 0n && x.out * 10n >= x.in * 9n).length;
    const friction = {
      steps: [
        { label: "Deposited", n: depositors.size },
        { label: "Turned on one-click trading", n: [...depositors].filter((x) => oneClick.has(x)).length },
        { label: "Made a first trade", n: [...depositors].filter((x) => traded.has(x)).length },
        { label: "Made 3+ trades", n: [...tradesOf.values()].filter((c) => c >= 3).length },
        { label: "Came back this week", n: [...traded].filter((x) => (lastActive.get(x) ?? 0) > now - 7 * DAY).length },
      ],
      signals: [
        { label: "Deposited but never traded", n: [...depositors].filter((x) => !traded.has(x)).length, hint: "The ticket or the minimum may be confusing." },
        { label: "Liquidated on their first trade", n: [...firstOf.values()].filter((p) => p.status === "liquidated").length, hint: "High leverage scares new people away." },
        { label: "One trade, then gone 2+ days", n: [...tradesOf].filter(([x, c]) => c === 1 && (lastActive.get(x) ?? 0) < now - 2 * DAY).length, hint: "They tried once and didn't come back." },
        { label: "Withdrew almost everything", n: withdrewAll, hint: "Took 90%+ of what they deposited back out." },
      ],
    };

    // ---- volume
    const vol = (from: number) => positions.filter((p) => Number(p.openedAt) >= from).reduce((s, p) => s + p.notional, 0n);
    const byMarket = new Map<string, bigint>();
    let agentVolume = 0n;
    for (const p of positions) {
      const m = marketName(p.market);
      byMarket.set(m, (byMarket.get(m) ?? 0n) + p.notional);
      if (p.signer && agentKey.has(p.signer)) agentVolume += p.notional;
    }
    const volume = {
      total: usd(proto.volume ?? 0n), last24h: usd(vol(now - DAY)), last7d: usd(vol(now - 7 * DAY)),
      trades: positions.length, open: positions.filter((p) => p.status === "open").length,
      byMarket: [...byMarket].map(([market, v]) => ({ market, usd: usd(v) })).sort((a, b) => b.usd - a.usd),
      agents: usd(agentVolume), humans: usd((proto.volume ?? 0n) - agentVolume),
    };

    // ---- money in the system
    const money = {
      deposits: usd(proto.deposits ?? 0n), withdrawals: usd(proto.withdrawals ?? 0n),
      userBalances: usd(totalBalances), inPositions: usd(totalMargin),
      poolCash: usd(lpCash), owedToWinners: usd(totalQueued), sideBucket: usd(sideBucket),
    };

    // ---- over time: one bucket per hour (24h), day (7d, 30d), week (1y) or month (all time)
    const firstAt = Math.min(now, ...traders.map((t) => Number(t.firstSeen)), ...positions.map((p) => Number(p.openedAt)));
    const span = { "24h": [DAY, 3600], "7d": [7 * DAY, DAY], "30d": [30 * DAY, DAY], "1y": [365 * DAY, 7 * DAY] } as const;
    // All time: days while the history is short, then weeks, then months.
    const age = now - firstAt + DAY;
    const [len, step] = range === "all" ? [Math.max(7 * DAY, age), age <= 90 * DAY ? DAY : age <= 2 * 365 * DAY ? 7 * DAY : 30 * DAY] : span[range];
    const from = Math.floor((now - len) / step) * step + step;
    const n = Math.max(1, Math.ceil((now + 1 - from) / step));
    const series = Array.from({ length: n }, (_, i) => ({ at: from + i * step, fees: 0, activation: 0, packs: 0, ai: 0, volume: 0, trades: 0, newWallets: 0, deposits: 0, withdrawals: 0 }));
    const slot = (t: bigint | number) => {
      const i = Math.floor((Number(t) - from) / step);
      return i >= 0 && i < n ? series[i] : undefined;
    };
    for (const p of positions) {
      const o = slot(p.openedAt);
      if (o) {
        o.volume += usd(p.notional);
        o.trades++;
      }
      const c = p.closedAt ? slot(p.closedAt) : undefined;
      if (c && p.fee) c.fees += usd(p.fee - p.fee / 2n);
    }
    for (const t of transfers) {
      const d = slot(t.at);
      if (!d) continue;
      if (t.kind === "deposit") {
        d.deposits += usd(t.amount);
        d.activation += usd(t.activationFee ?? 0n);
      } else d.withdrawals += usd(t.amount);
    }
    for (const t of traders) {
      const d = slot(t.firstSeen);
      if (d) d.newWallets++;
    }
    for (const x of offchain.packHours) {
      const d = slot(x.at);
      if (d) d.packs += x.usd;
    }
    for (const x of offchain.aiHours) {
      const d = slot(x.at);
      if (d) d.ai += x.usd;
    }

    return { at: now, revenue, ai, services, errors: { agents: agentErrors }, friction, users, volume, money, features, range, step, series: series.map((x) => ({ ...x, revenue: x.fees + x.activation + x.packs })) };
  }
}
