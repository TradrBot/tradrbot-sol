/**
 * Hosted agents' loop. Every tick (1 min) each running agent is checked; it only asks its model when a decision is due:
 * - 15 minutes since its last decision, or
 * - a market moved more than 0.5% since then, or
 * - one of its positions is past +25% / -20% on margin (near a target or a stop).
 * At most 48 decisions a day per agent. The model proposes, the code disposes: margin, leverage, one open position, the
 * daily loss stop and the trade credits are enforced here, whatever the model asked for.
 * An agent only manages the positions it opened itself (signed by its key); the owner's own trades are left alone.
 * Each open or close is a transaction signed by the agent's session key and sent through the relayer (trade.ts).
 */
import type { Address } from "@solana/kit";

import type { HostedAgentRow, Store } from "../store.js";
import { decide, type Decision } from "./brain.js";
import { decryptKey } from "./crypto.js";
import type { Trader } from "./trade.js";

export const RUNNER = {
  tickMs: 60_000,
  minGapMs: 15 * 60_000,
  moveTriggerPct: 0.5,
  maxDecisionsPerDay: 48,
  maxOpenPositions: 1,
  /** Smallest position (margin × leverage) a trade may have: the app's floor, also for agents. */
  minPositionUsdg: Number(process.env.MIN_POSITION_USDG ?? 1_000),
  freeTrades: 2,
  /** Per wallet: hosted agents at once (running, paused, out of trades), and keys waiting to be launched. */
  maxAgentsPerWallet: 3,
  maxPendingPerWallet: 3,
  /** Below this trading balance an agent cannot open anything, so its model is not asked at all. */
  minBalanceUsdg: 10,
  /** Trade packs, paid from the trading balance to the treasury (one signature). */
  packs: [
    { usdg: 2, trades: 5 },
    { usdg: 5, trades: 15 },
    { usdg: 10, trades: 35 },
  ],
} as const;

export function startRunner(o: { store: Store; trader: Trader; apiKey: string; apiUrl: string; log: (m: string) => void; idle?: () => Promise<boolean> }) {
  let busy = false;
  const today = () => new Date().toISOString().slice(0, 10);

  /** Realized PnL today of the positions this agent opened (from the wallet's history). */
  async function lossToday(a: HostedAgentRow) {
    const res = await fetch(`${o.apiUrl}/api/history/${a.wallet}`, { signal: AbortSignal.timeout(15_000) });
    const { items } = (await res.json()) as { items: { type: string; signer?: string | null; pnl: string; at: number }[] };
    const start = Date.parse(`${today()}T00:00:00Z`) / 1000;
    return items.filter((i) => (i.type === "close" || i.type === "liquidation") && i.signer === a.key && i.at >= start).reduce((s, i) => s + Number(i.pnl), 0);
  }

  async function step(a: HostedAgentRow, markets: Awaited<ReturnType<Trader["loadConfig"]>>["markets"], prices: Map<number, { usd: number }>) {
    const now = Date.now();
    if (a.decisions_day !== today()) {
      await o.store.updateHostedAgent(a.key, { decisions_day: today(), decisions_today: 0, ...(a.status === "daily_limit" ? { status: "running" } : {}) });
      a.decisions_today = 0;
      if (a.status === "daily_limit") a.status = "running";
    }
    const account = await o.trader.account(a.wallet);
    const mine = account.positions.filter((p) => p.signer === a.key);
    const left = await o.store.tradeCredits(a.wallet);
    const hasCredits = left.free + left.paid > 0;
    if (!hasCredits && !mine.length) {
      if (a.status !== "no_credits") await o.store.updateHostedAgent(a.key, { status: "no_credits" });
      return;
    }
    // Nothing open and no money to open with: no model call (each one costs us OpenRouter credits).
    if (!mine.length && account.availableUsdg < RUNNER.minBalanceUsdg) return;
    // Is a decision due?
    const last = a.last_decision_at ? new Date(a.last_decision_at).getTime() : 0;
    const moved = markets.some((m) => {
      const before = a.last_prices?.[String(m.id)];
      const p = prices.get(m.id)?.usd;
      return before && p ? (Math.abs(p - before) / before) * 100 >= RUNNER.moveTriggerPct : false;
    });
    const nearExit = mine.some((p) => p.pnl != null && (Number(p.pnl) / Number(p.margin) >= 0.25 || Number(p.pnl) / Number(p.margin) <= -0.2));
    if (now - last < RUNNER.minGapMs && !moved && !nearExit) return;
    if (a.decisions_today >= RUNNER.maxDecisionsPerDay) {
      if (a.status !== "daily_limit") await o.store.updateHostedAgent(a.key, { status: "daily_limit" });
      return;
    }

    const loss = await lossToday(a);
    const stopped = loss <= -a.max_daily_loss;
    const listed = markets.filter((m) => m.listed);
    const changes = await Promise.all(listed.map((m) => o.trader.changes(m.id).catch(() => ({ change15m: null, change1h: null, change24h: null }))));
    const recent = (await o.store.decisions(a.key, 6)).map((d) => ({ at: new Date(d.at).toISOString().slice(11, 16), action: d.action, reason: d.reason?.slice(0, 140) }));
    const state = {
      time: new Date(now).toISOString(),
      markets: Object.fromEntries(listed.map((m, i) => [m.symbol.replace("/USD", ""), { price: prices.get(m.id)?.usd ?? null, ...changes[i], maxLeverage: m.maxLeverage, minMarginUsdg: Number(BigInt(m.minMargin)) / 1e6 }])),
      account: {
        availableUsdg: account.availableUsdg,
        yourOpenPositions: mine.map((p) => ({ positionId: p.id, market: p.market.replace("/USD", ""), side: p.side, marginUsdg: Number(p.margin), leverage: p.leverage, entryPrice: Number(p.entryPrice), markPrice: p.markPrice == null ? null : Number(p.markPrice), liquidationPrice: p.liquidationPrice == null ? null : Number(p.liquidationPrice), pnlUsdg: p.pnl == null ? null : Number(p.pnl), openMinutes: Math.round((now / 1000 - p.openedAt) / 60) })),
        realizedTodayUsdg: Number(loss.toFixed(2)),
        canOpenNewTrades: hasCredits && !stopped && mine.length < RUNNER.maxOpenPositions,
        ...(stopped ? { note: "Daily loss limit reached: you can only close positions today." } : {}),
        ...(!hasCredits ? { note: "Out of trade credits: you can only close positions." } : {}),
      },
      yourRecentDecisions: recent,
    };

    let decision: Decision;
    let cost: number | null = null;
    try {
      ({ decision, cost } = await decide(o.apiKey, a.model, {
        name: a.name, style: a.style, instructions: a.instructions,
        limits: { maxMarginUsdg: a.max_margin, maxLeverage: a.max_leverage, maxOpenPositions: RUNNER.maxOpenPositions, minPositionUsdg: RUNNER.minPositionUsdg },
        state,
      }));
    } catch (e) {
      await o.store.logDecision(a.key, { action: "error", ok: false, error: String((e as Error).message).slice(0, 300) });
      // A failed call retries in 2 minutes, not at the next 15-minute slot.
      await o.store.updateHostedAgent(a.key, { last_decision_at: new Date(now - RUNNER.minGapMs + 2 * 60_000), decisions_today: a.decisions_today + 1, decisions_day: today() });
      return;
    }
    const lastPrices = Object.fromEntries(markets.map((m) => [String(m.id), prices.get(m.id)?.usd ?? 0]));
    await o.store.updateHostedAgent(a.key, { last_decision_at: new Date(), last_prices: lastPrices, decisions_today: a.decisions_today + 1, decisions_day: today() });

    const seed = decryptKey(a.enc_key);
    if (decision.action === "open") {
      const m = listed.find((x) => x.symbol.startsWith(`${decision.market}/`));
      const minMargin = m ? Number(BigInt(m.minMargin)) / 1e6 : 10;
      const why = !m ? "market not tradable" : !hasCredits ? "no trade credits" : stopped ? "daily loss limit reached" : mine.length >= RUNNER.maxOpenPositions ? "already has an open position" : null;
      if (why) return o.store.logDecision(a.key, { action: "skip", details: decision, reason: decision.reason, ok: false, error: why, cost: cost ?? undefined });
      const margin = Math.floor(Math.min(decision.marginUsdg || 0, a.max_margin, account.availableUsdg) * 100) / 100;
      const cap = Math.min(a.max_leverage, m!.maxLeverage);
      // Positions start at $1,000: too little leverage for that is raised to the minimum, within the risk cap.
      const floor = Math.ceil(RUNNER.minPositionUsdg / Math.max(margin, 1));
      const leverage = Math.max(1, floor, Math.min(decision.leverage || 1, cap));
      if (leverage > cap) return o.store.logDecision(a.key, { action: "skip", details: decision, reason: decision.reason, ok: false, error: `a ${margin} USDG trade needs ${floor}x to reach the ${RUNNER.minPositionUsdg} USDG minimum position, above this agent's ${cap}x limit`, cost: cost ?? undefined });
      if (margin < minMargin) return o.store.logDecision(a.key, { action: "skip", details: decision, reason: decision.reason, ok: false, error: `margin below the ${minMargin} USDG minimum`, cost: cost ?? undefined });
      try {
        const r = await o.trader.open(seed, a.wallet as Address, { marketId: m!.id, isLong: decision.side === "long", marginUsdg: margin, leverage });
        await o.store.useTradeCredit(a.wallet);
        await o.store.logDecision(a.key, { action: "open", details: { market: decision.market, side: decision.side, marginUsdg: margin, leverage, positionId: r.positionId, price: r.price, tx: r.tx, asked: { marginUsdg: decision.marginUsdg, leverage: decision.leverage } }, reason: decision.reason, cost: cost ?? undefined });
        o.log(`${a.name} (${a.model}) ${decision.side} ${decision.market} ${margin} USDG ×${leverage}`);
      } catch (e) {
        await o.store.logDecision(a.key, { action: "open", details: decision, reason: decision.reason, ok: false, error: String((e as Error).message).slice(0, 300), cost: cost ?? undefined });
      }
      return;
    }
    if (decision.action === "close") {
      const p = mine.find((x) => x.id === decision.positionId) ?? (mine.length === 1 ? mine[0] : undefined);
      if (!p) return o.store.logDecision(a.key, { action: "skip", details: decision, reason: decision.reason, ok: false, error: "no such open position", cost: cost ?? undefined });
      // The AI takes a while to answer: the position may have been liquidated (or closed by hand) meanwhile.
      const gone = () => o.store.logDecision(a.key, { action: "skip", details: { ...decision, note: `position ${p.id} was already closed (liquidated or closed elsewhere)` }, reason: decision.reason, cost: cost ?? undefined });
      const still = await o.trader.account(a.wallet).then((x) => x.positions.some((q) => q.id === p.id)).catch(() => true);
      if (!still) return gone();
      try {
        const r = await o.trader.close(seed, p);
        await o.store.logDecision(a.key, { action: "close", details: { positionId: p.id, market: p.market.replace("/USD", ""), side: p.side, pnlUsdg: p.pnl == null ? null : Number(p.pnl), price: r.price, tx: r.tx }, reason: decision.reason, cost: cost ?? undefined });
      } catch (e) {
        if ((e as { code?: string }).code === "AccountNotInitialized") return gone();
        await o.store.logDecision(a.key, { action: "close", details: decision, reason: decision.reason, ok: false, error: String((e as Error).message).slice(0, 300), cost: cost ?? undefined });
      }
      return;
    }
    await o.store.logDecision(a.key, { action: "hold", reason: decision.reason, cost: cost ?? undefined });
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (await o.idle?.().catch(() => false)) return; // agents switched off for now (features.ts)
      const agents = await o.store.hostedAgents({ status: ["running", "no_credits", "daily_limit"] });
      if (!agents.length) return;
      const [config, quotes] = await Promise.all([o.trader.loadConfig(), o.trader.quotes()]);
      for (const a of agents) {
        try {
          await step(a, config.markets, quotes);
        } catch (e) {
          o.log(`agent ${a.key}: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      o.log(`tick: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => void tick(), RUNNER.tickMs);
  timer.unref?.();
  setTimeout(() => void tick(), 5_000).unref?.();
  return { tick, stop: () => clearInterval(timer) };
}

