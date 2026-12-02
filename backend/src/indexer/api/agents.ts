/**
 * AI agents API:
 *   POST /api/agents           { wallet, key, model, name, issuedAt, signature }: the wallet's `signMessage` of
 *                              `agentMessage` labels its session key `key` as its agent (and the registrar marks it)
 *   GET  /api/agents/:wallet   the wallet's agents: on-chain status (active, expired, revoked) and what each traded
 */
import { isAddress, type Address } from "@solana/kit";

import { cluster } from "../../shared/config.js";
import { RateLimiter, usd } from "../../shared/http.js";
import { AGENT_MODELS, checkAgentName, sessionStatus, type AgentModel, type Registrar } from "../agents.js";
import { ipOf, type App } from "../app.js";
import { big, type Db } from "../db.js";
import { comingSoon, type Features } from "../features.js";
import { agentMessage, freshIssuedAt, verifyMessage } from "../messages.js";
import { FIRST_AGENT_TRADE_POINTS } from "../points.js";
import type { Season } from "../season.js";
import type { Store } from "../store.js";
import type { Rpc } from "../../shared/solana.js";

export function agentRoutes(app: App, o: { db: Db; rpc: Rpc; store: Store; season: Season; features: Features; registrar?: Registrar }) {
  const limit = new RateLimiter(10, 0.2);

  app.post("/api/agents", async (c) => {
    if (!limit.allow(ipOf(c))) return c.json({ code: "RATE_LIMITED", message: "Too many attempts. Please wait a minute." }, 429);
    if (!(await o.features.on("agents"))) return c.json(comingSoon("Agents"), 403);
    const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const wallet = String(b.wallet ?? "");
    const key = String(b.key ?? "");
    const model = String(b.model ?? "") as AgentModel;
    const name = checkAgentName(b.name);
    if (!isAddress(wallet) || !isAddress(key) || wallet === key) return c.json({ code: "INVALID_REQUEST", message: "Invalid wallet or key address." }, 400);
    if (!AGENT_MODELS.includes(model)) return c.json({ code: "INVALID_REQUEST", message: `Model must be one of ${AGENT_MODELS.join(", ")}.` }, 400);
    if (!name.ok) return c.json({ code: "INVALID_REQUEST", message: name.message }, 400);
    if (!freshIssuedAt(b.issuedAt)) return c.json({ code: "CHALLENGE_EXPIRED", message: "This signature has expired. Please sign again." }, 410);
    if (!(await verifyMessage(wallet, agentMessage(wallet, key, model, name.name, b.issuedAt, cluster()), b.signature))) {
      return c.json({ code: "INVALID_SIGNATURE", message: "The signature does not belong to this wallet." }, 401);
    }
    if (!(await o.store.setAgent(key, wallet, model, name.name))) return c.json({ code: "KEY_TAKEN", message: "This key belongs to another wallet." }, 409);
    void o.registrar?.mark(wallet, key);
    o.season.forget();
    return c.json({ wallet, key, model, name: name.name });
  });

  app.get("/api/agents/:wallet", async (c) => {
    const wallet = c.req.param("wallet");
    if (!isAddress(wallet)) return c.json({ code: "INVALID_REQUEST", message: "Invalid wallet address." }, 400);
    const mine = (await o.store.agents()).filter((a) => a.wallet === wallet);
    const keys = mine.map((a) => a.key as Address);
    const [statuses, rows, trader] = await Promise.all([
      keys.length ? sessionStatus(o.rpc, wallet, keys) : [],
      keys.length ? o.db.query(`SELECT signer, status, pnl, notional, points FROM position WHERE "user" = $1 AND signer = ANY($2)`, [wallet, keys]) : { rows: [] },
      o.db.query(`SELECT first_agent_trade_at FROM trader WHERE address = $1`, [wallet]),
    ]);
    type Row = { signer: string; status: string; pnl: string | null; notional: string; points: string | null };
    const agents = mine.map((a, i) => {
      const ps = (rows.rows as Row[]).filter((p) => p.signer === a.key);
      const closed = ps.filter((p) => p.status !== "open");
      return {
        key: a.key,
        model: a.model,
        name: a.name,
        createdAt: a.createdAt.toISOString(),
        status: statuses[i]!.status,
        expiresAt: statuses[i]!.expiresAt,
        stats: {
          trades: closed.length,
          open: ps.length - closed.length,
          wins: closed.filter((p) => big(p.pnl) > 0n).length,
          pnl: usd(closed.reduce((s, p) => s + big(p.pnl), 0n)),
          volume: usd(ps.reduce((s, p) => s + big(p.notional), 0n)),
          points: closed.reduce((s, p) => s + big(p.points), 0n).toString(),
        },
      };
    });
    return c.json({ wallet, agents, firstTradeBonus: { points: Number(FIRST_AGENT_TRADE_POINTS), earned: trader.rows[0]?.first_agent_trade_at != null } });
  });
}
