/**
 * Hosted agents (TradrBot runs them):
 *   GET  /api/runner/models            models, styles, free trades and the trade packs
 *   POST /api/runner/keys              { wallet } → a fresh agent session key address (pending, its seed kept encrypted)
 *   POST /api/runner/launch            { wallet, key, model, name, style, instructions, maxMargin, maxLeverage,
 *                                        maxDailyLoss, tx }: the wallet registered `key` as its session key on-chain
 *                                        (`tx`); checked on-chain here, then the agent starts running
 *   POST /api/runner/control           { wallet, key, action: pause|resume|stop, issuedAt, signature } (`controlMessage`)
 *   POST /api/runner/credits           { wallet, key?, tx }: a withdrawal of a pack price to the treasury → trades
 *   GET  /api/runner/agents/:wallet    the wallet's hosted agents, trades left and last decisions
 */
import { randomBytes } from "node:crypto";

import { createKeyPairSignerFromPrivateKeyBytes, isAddress, isSignature, type Address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";

import { cluster, programId } from "../../shared/config.js";
import { RateLimiter } from "../../shared/http.js";
import { eventAuthority, eventsFromTransaction, type JsonTransaction } from "../../shared/events.js";
import type { Rpc } from "../../shared/solana.js";
import { checkAgentName, sessionStatus, type Registrar } from "../agents.js";
import { ipOf, type App, type AppContext } from "../app.js";
import { comingSoon, type Features } from "../features.js";
import { controlMessage, freshIssuedAt, verifyMessage } from "../messages.js";
import { MODELS, STYLES, styleOf } from "../runner/brain.js";
import { encryptKey } from "../runner/crypto.js";
import { RUNNER } from "../runner/loop.js";
import type { Trader } from "../runner/trade.js";
import type { Season } from "../season.js";
import type { Store } from "../store.js";

export type RunnerRoutesOptions = {
  rpc: Rpc;
  store: Store;
  season: Season;
  trader: Trader;
  features: Features;
  /** The treasury wallet (owner of the token account pack payments go to) and the collateral mint/token program. */
  treasury: Address | undefined;
  collateral: () => Promise<{ mint: Address; tokenProgram: Address }>;
  enabled: boolean;
  registrar?: Registrar;
};

export function runnerRoutes(app: App, o: RunnerRoutesOptions) {
  const limit = new RateLimiter(20, 0.3);
  const bad = (c: AppContext, code: string, message: string, status: 400 | 401 | 402 | 403 | 404 | 409 | 410 | 429 | 500 | 502 | 503 = 400) => c.json({ code, message }, status);
  const body = async (c: AppContext) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const gate = async (c: AppContext) => {
    if (!o.enabled) return bad(c, "DISABLED", "Hosted agents are not available right now.", 503);
    if (!(await o.features.on("agents"))) return c.json(comingSoon("Agents"), 403);
    if (!limit.allow(ipOf(c))) return bad(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.", 429);
  };
  const active = (rows: { status: string }[]) => rows.filter((r) => r.status !== "pending" && r.status !== "stopped").length;

  app.get("/api/runner/models", (c) =>
    c.json({
      enabled: o.enabled,
      models: Object.entries(MODELS).map(([id, m]) => ({ ...m, openrouter: m.id, id })),
      styles: Object.entries(STYLES).map(([id, s]) => ({ id, ...s })),
      freeTrades: RUNNER.freeTrades,
      packs: RUNNER.packs,
      minPositionUsdg: RUNNER.minPositionUsdg,
      cadence: { minutes: RUNNER.minGapMs / 60_000, moveTriggerPct: RUNNER.moveTriggerPct, maxDecisionsPerDay: RUNNER.maxDecisionsPerDay },
    }),
  );

  app.post("/api/runner/keys", async (c) => {
    const refused = await gate(c);
    if (refused) return refused;
    const wallet = String((await body(c)).wallet ?? "");
    if (!isAddress(wallet)) return bad(c, "INVALID_REQUEST", "Invalid wallet address.");
    // Each hosted agent costs AI calls: a few per wallet, and keys never launched expire within the hour.
    await o.store.purgePendingAgents(60 * 60_000);
    const mine = await o.store.hostedAgents({ wallet });
    if (mine.filter((r) => r.status === "pending").length >= RUNNER.maxPendingPerWallet) return bad(c, "TOO_MANY", "Finish launching your agent first, or wait an hour.", 429);
    if (active(mine) >= RUNNER.maxAgentsPerWallet) return bad(c, "TOO_MANY", `You can run up to ${RUNNER.maxAgentsPerWallet} agents. Stop one to start another.`, 409);
    const seed = new Uint8Array(randomBytes(32));
    const { address: key } = await createKeyPairSignerFromPrivateKeyBytes(seed);
    await o.store.createPendingAgent(key, wallet, encryptKey(seed));
    return c.json({ key });
  });

  app.post("/api/runner/launch", async (c) => {
    const refused = await gate(c);
    if (refused) return refused;
    const b = await body(c);
    const wallet = String(b.wallet ?? "");
    const key = String(b.key ?? "");
    if (!isAddress(wallet) || !isAddress(key)) return bad(c, "INVALID_REQUEST", "Invalid wallet or key.");
    const model = String(b.model ?? "");
    if (!MODELS[model]) return bad(c, "INVALID_REQUEST", `Model must be one of ${Object.keys(MODELS).join(", ")}.`);
    const style = STYLES[String(b.style)] ? String(b.style) : "balanced";
    const name = checkAgentName(b.name || MODELS[model]!.label);
    if (!name.ok) return bad(c, "INVALID_REQUEST", name.message);
    const instructions = String(b.instructions ?? "").trim().slice(0, 400);
    const maxMargin = Number(b.maxMargin);
    // The risk level sets the leverage cap; an explicit maxLeverage can only lower it.
    const cap = styleOf(style).maxLeverage;
    const maxLeverage = Math.min(cap, Math.round(Number(b.maxLeverage ?? cap)) || cap);
    const maxDailyLoss = Number(b.maxDailyLoss ?? maxMargin * 3);
    if (!(maxMargin >= 10 && maxMargin <= 10_000) || !(maxLeverage >= 1 && maxLeverage <= 1000) || !(maxDailyLoss > 0)) {
      return bad(c, "INVALID_REQUEST", "Max per trade must be 10 to 10,000 USDG and leverage 1 to 1000×.");
    }
    if (maxMargin * maxLeverage < RUNNER.minPositionUsdg) {
      return bad(c, "BELOW_MINIMUM", `Trades must be at least a ${RUNNER.minPositionUsdg} USDG position: ${maxMargin} USDG per trade needs at least ${Math.ceil(RUNNER.minPositionUsdg / maxMargin)}x leverage.`);
    }
    const row = await o.store.hostedAgent(key);
    if (!row || row.wallet !== wallet) return bad(c, "NOT_FOUND", "Unknown agent key for this wallet. Start again.", 404);
    if (row.status !== "pending") return bad(c, "ALREADY_LAUNCHED", "This agent is already running.", 409);
    if (active(await o.store.hostedAgents({ wallet })) >= RUNNER.maxAgentsPerWallet) return bad(c, "TOO_MANY", `You can run up to ${RUNNER.maxAgentsPerWallet} agents. Stop one to start another.`, 409);
    const balance = await o.trader.account(wallet).then((a) => a.availableUsdg).catch(() => 0);
    if (balance < RUNNER.minBalanceUsdg) return bad(c, "NO_FUNDS", `Deposit at least ${RUNNER.minBalanceUsdg} USDG first: your agent trades your balance.`, 402);
    // Only the wallet can register a session key: a live one on-chain is the wallet's authorization.
    const [s] = await sessionStatus(o.rpc, wallet, [key]);
    if (s?.status !== "active") return bad(c, "NOT_AUTHORIZED", "The agent key is not registered for this wallet yet. Try again in a moment.", 409);

    await o.store.setAgent(key, wallet, model, name.name);
    void o.registrar?.mark(wallet, key);
    // Free trades once per wallet (its first hosted agent); trades belong to the wallet, shared by its agents.
    const launchedBefore = (await o.store.hostedAgents({ wallet })).some((x) => x.status !== "pending");
    const had = await o.store.tradeCredits(wallet);
    await o.store.openTradeCredits(wallet, !launchedBefore && !had.exists ? RUNNER.freeTrades : 0);
    const left = await o.store.tradeCredits(wallet);
    await o.store.updateHostedAgent(key, {
      status: left.free + left.paid > 0 ? "running" : "no_credits",
      model,
      name: name.name,
      style,
      instructions,
      max_margin: maxMargin,
      max_leverage: maxLeverage,
      max_daily_loss: maxDailyLoss,
    });
    o.season.forget();
    return c.json({ key, status: "running", freeTrades: left.free, tradesLeft: left.free + left.paid });
  });

  app.post("/api/runner/control", async (c) => {
    if (!limit.allow(ipOf(c))) return bad(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.", 429);
    const b = await body(c);
    const wallet = String(b.wallet ?? "");
    const key = String(b.key ?? "");
    const action = String(b.action ?? "");
    if (!isAddress(wallet) || !isAddress(key) || !["pause", "resume", "stop"].includes(action)) return bad(c, "INVALID_REQUEST", "Invalid request.");
    if (!freshIssuedAt(b.issuedAt)) return bad(c, "CHALLENGE_EXPIRED", "This signature has expired. Please sign again.", 410);
    const row = await o.store.hostedAgent(key);
    if (!row || row.wallet !== wallet) return bad(c, "NOT_FOUND", "Unknown agent.", 404);
    if (!(await verifyMessage(wallet, controlMessage(wallet, key, action, b.issuedAt, cluster()), b.signature))) return bad(c, "INVALID_SIGNATURE", "The signature does not belong to this wallet.", 401);
    if (row.status === "stopped") return bad(c, "STOPPED", "This agent was stopped. Launch a new one.", 409);
    const left = await o.store.tradeCredits(wallet);
    const status = action === "pause" ? "paused" : action === "stop" ? "stopped" : left.free + left.paid > 0 ? "running" : "no_credits";
    await o.store.updateHostedAgent(key, { status, ...(action === "resume" ? { last_decision_at: null } : {}) });
    if (status === "stopped") await o.store.purgeHostedAgentKey(key);
    return c.json({ key, status });
  });

  app.post("/api/runner/credits", async (c) => {
    if (!limit.allow(ipOf(c))) return bad(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.", 429);
    const b = await body(c);
    const wallet = String(b.wallet ?? "");
    const key = String(b.key ?? "");
    const tx = String(b.tx ?? "");
    if (!isAddress(wallet) || (key && !isAddress(key)) || !isSignature(tx)) return bad(c, "INVALID_REQUEST", "Invalid request.");
    if (!o.treasury) return bad(c, "DISABLED", "Hosted agents are not available right now.", 503);
    const [found, { mint, tokenProgram }] = await Promise.all([
      o.rpc.getTransaction(tx, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send(),
      o.collateral(),
    ]);
    if (!found || found.meta?.err) return bad(c, "NOT_PAID", "That transaction is not confirmed (yet).");
    const [treasuryToken] = await findAssociatedTokenPda({ owner: o.treasury, mint, tokenProgram });
    const paid = eventsFromTransaction(found as unknown as JsonTransaction, programId(), await eventAuthority())
      .flatMap((e) => (e.name === "Withdrawn" && e.data.user === wallet && e.data.to === treasuryToken ? [e.data.amount] : []))
      .reduce((s, a) => s + a, 0n);
    const pack = RUNNER.packs.find((p) => BigInt(p.usdg * 1e6) === paid);
    if (!pack) return bad(c, "NOT_PAID", "No trade pack payment from this wallet to the treasury in that transaction.");
    if (!(await o.store.addPayment(tx, wallet, key || null, pack.usdg, pack.trades))) return bad(c, "ALREADY_COUNTED", "This payment was already added.", 409);
    const left = await o.store.tradeCredits(wallet);
    return c.json({ wallet, added: pack.trades, tradesLeft: left.free + left.paid });
  });

  app.get("/api/runner/agents/:wallet", async (c) => {
    const wallet = c.req.param("wallet");
    if (!isAddress(wallet)) return bad(c, "INVALID_REQUEST", "Invalid wallet address.");
    const rows = (await o.store.hostedAgents({ wallet })).filter((r) => r.status !== "pending");
    const left = await o.store.tradeCredits(wallet);
    const today = new Date().toISOString().slice(0, 10);
    const agents = await Promise.all(
      rows.map(async (r) => ({
        key: r.key,
        model: r.model,
        modelLabel: MODELS[r.model]?.label ?? r.model,
        name: r.name,
        style: r.style,
        styleLabel: styleOf(r.style).label,
        instructions: r.instructions,
        status: r.status,
        maxMargin: r.max_margin,
        maxLeverage: r.max_leverage,
        maxDailyLoss: r.max_daily_loss,
        decisionsToday: r.decisions_day === today ? r.decisions_today : 0,
        lastDecisionAt: r.last_decision_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
        decisions: (await o.store.decisions(r.key, 12)).map((d) => ({ id: String(d.id), at: d.at.toISOString(), action: d.action, details: d.details, reason: d.reason, ok: d.ok, error: d.error, cost: d.cost })),
        aiCost: await o.store.decisionCost(r.key),
      })),
    );
    return c.json({ wallet, trades: { free: left.free, paid: left.paid, left: left.free + left.paid }, agents, packs: RUNNER.packs, treasury: o.treasury ?? null });
  });
}
