/**
 * Off-chain state the API writes (tables in `<schema>_offchain`, db.ts): usernames and their challenges, referrals,
 * agent keys, hosted agents with their decisions, trade credits and pack payments, and the launch switches.
 * Addresses are base58 as given (case-sensitive).
 */
import { randomBytes, randomUUID } from "node:crypto";

import type { Db } from "./db.js";

export type Profile = { wallet: string; username: string; createdAt: Date; updatedAt: Date };
export type Challenge = { id: string; wallet: string; username: string; nonce: string; expiresAt: Date; usedAt: Date | null };
export type AgentKey = { key: string; wallet: string; model: string; name: string; createdAt: Date };
export type HostedStatus = "pending" | "running" | "paused" | "no_credits" | "stopped" | "daily_limit";
export type HostedAgentRow = {
  key: string;
  wallet: string;
  enc_key: string;
  status: HostedStatus;
  model: string;
  name: string;
  style: string;
  instructions: string;
  max_margin: number;
  max_leverage: number;
  max_daily_loss: number;
  last_decision_at: Date | null;
  last_prices: Record<string, number> | null;
  decisions_day: string | null;
  decisions_today: number;
  created_at: Date;
};
export type Decision = { action: string; details?: unknown; reason?: string; ok?: boolean; error?: string; cost?: number };

export class UsernameTaken extends Error {}

type ProfileRow = { wallet: string; username: string; created_at: Date; updated_at: Date };
const toProfile = (r: ProfileRow): Profile => ({ wallet: r.wallet, username: r.username, createdAt: r.created_at, updatedAt: r.updated_at });

const HOSTED_FIELDS = ["status", "model", "name", "style", "instructions", "max_margin", "max_leverage", "max_daily_loss", "last_decision_at", "last_prices", "decisions_day", "decisions_today"] as const;

export function createStore(db: Db) {
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as T | undefined;
  const all = async <T>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as T[];

  return {
    // ---------------------------------------------------------------- profiles
    byWallet: async (wallet: string) => {
      const r = await one<ProfileRow>(`SELECT * FROM profile WHERE wallet = $1`, [wallet]);
      return r && toProfile(r);
    },
    byUsername: async (username: string) => {
      const r = await one<ProfileRow>(`SELECT * FROM profile WHERE username = $1`, [username]);
      return r && toProfile(r);
    },
    /** wallet → username for the given wallets. */
    async usernames(wallets: string[]) {
      if (!wallets.length) return new Map<string, string>();
      const rows = await all<{ wallet: string; username: string }>(`SELECT wallet, username FROM profile WHERE wallet = ANY($1)`, [wallets]);
      return new Map(rows.map((r) => [r.wallet, r.username]));
    },
    async createChallenge(wallet: string, username: string, ttlSeconds: number): Promise<Challenge> {
      const c = { id: randomUUID(), wallet, username, nonce: `0x${randomBytes(32).toString("hex")}`, expiresAt: new Date(Math.floor(Date.now() / 1000 + ttlSeconds) * 1000), usedAt: null };
      await db.query(`INSERT INTO challenge (id, wallet, username, nonce, expires_at) VALUES ($1, $2, $3, $4, $5)`, [c.id, wallet, username, c.nonce, c.expiresAt]);
      return c;
    },
    async challenge(id: string): Promise<Challenge | undefined> {
      const r = await one<{ id: string; wallet: string; username: string; nonce: string; expires_at: Date; used_at: Date | null }>(`SELECT * FROM challenge WHERE id = $1`, [id]);
      return r && { id: r.id, wallet: r.wallet, username: r.username, nonce: r.nonce, expiresAt: r.expires_at, usedAt: r.used_at };
    },
    /** Atomic: of two requests with the same challenge, only one gets `true`. */
    consumeChallenge: async (id: string) => (await db.query(`UPDATE challenge SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now()`, [id])).rowCount === 1,
    pruneChallenges: () => db.query(`DELETE FROM challenge WHERE expires_at < now() - interval '1 hour'`),
    async setUsername(wallet: string, username: string) {
      try {
        const r = await one<ProfileRow>(
          `INSERT INTO profile (wallet, username) VALUES ($1, $2)
           ON CONFLICT (wallet) DO UPDATE SET username = EXCLUDED.username,
             updated_at = CASE WHEN profile.username = EXCLUDED.username THEN profile.updated_at ELSE now() END
           RETURNING *`,
          [wallet, username],
        );
        return toProfile(r!);
      } catch (e) {
        if ((e as { code?: string }).code === "23505") throw new UsernameTaken(username);
        throw e;
      }
    },

    // ---------------------------------------------------------------- referrals
    setReferrer: async (referee: string, referrer: string) =>
      (await db.query(`INSERT INTO referral (referee, referrer, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [referee, referrer, Math.floor(Date.now() / 1000)])).rowCount === 1,

    // ---------------------------------------------------------------- agent keys
    /** False if the key already belongs to another wallet; the same wallet re-registering updates model and name. */
    setAgent: async (key: string, wallet: string, model: string, name: string) =>
      (
        await db.query(
          `INSERT INTO agent (key, wallet, model, name) VALUES ($1, $2, $3, $4)
           ON CONFLICT (key) DO UPDATE SET model = EXCLUDED.model, name = EXCLUDED.name WHERE agent.wallet = EXCLUDED.wallet`,
          [key, wallet, model, name],
        )
      ).rowCount === 1,
    async agents(): Promise<AgentKey[]> {
      const rows = await all<{ key: string; wallet: string; model: string; name: string; created_at: Date }>(`SELECT * FROM agent ORDER BY created_at`);
      return rows.map((r) => ({ key: r.key, wallet: r.wallet, model: r.model, name: r.name, createdAt: r.created_at }));
    },

    // ---------------------------------------------------------------- hosted agents
    createPendingAgent: (key: string, wallet: string, encKey: string) => db.query(`INSERT INTO hosted_agent (key, wallet, enc_key) VALUES ($1, $2, $3)`, [key, wallet, encKey]),
    purgePendingAgents: (maxAgeMs: number) => db.query(`DELETE FROM hosted_agent WHERE status = 'pending' AND created_at < now() - ($1 || ' milliseconds')::interval`, [String(maxAgeMs)]),
    hostedAgent: (key: string) => one<HostedAgentRow>(`SELECT * FROM hosted_agent WHERE key = $1`, [key]),
    hostedAgents: (f: { wallet?: string; status?: HostedStatus[] } = {}) =>
      all<HostedAgentRow>(`SELECT * FROM hosted_agent WHERE ($1::text IS NULL OR wallet = $1) AND ($2::text[] IS NULL OR status = ANY($2)) ORDER BY created_at DESC`, [f.wallet ?? null, f.status ?? null]),
    /** A stopped agent never runs again: its encrypted key is wiped so a DB leak can't use it while it's valid on-chain. */
    purgeHostedAgentKey: (key: string) => db.query(`UPDATE hosted_agent SET enc_key = '' WHERE key = $1 AND status = 'stopped'`, [key]),
    async updateHostedAgent(key: string, fields: Partial<Pick<HostedAgentRow, (typeof HOSTED_FIELDS)[number]>>) {
      const entries = Object.entries(fields).filter(([k]) => (HOSTED_FIELDS as readonly string[]).includes(k));
      if (!entries.length) return;
      const set = entries.map(([k], i) => `${k} = $${i + 2}`).join(", ");
      await db.query(`UPDATE hosted_agent SET ${set} WHERE key = $1`, [key, ...entries.map(([, v]) => (v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v))]);
    },
    logDecision: (key: string, d: Decision) =>
      db.query(`INSERT INTO agent_decision (key, action, details, reason, ok, error, cost) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
        key,
        d.action,
        d.details === undefined ? null : JSON.stringify(d.details, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
        d.reason ?? null,
        d.ok ?? true,
        d.error ?? null,
        d.cost ?? null,
      ]),
    decisions: (key: string, limit = 20) =>
      all<{ id: string; at: Date; action: string; details: unknown; reason: string | null; ok: boolean; error: string | null; cost: number | null }>(
        `SELECT id, at, action, details, reason, ok, error, cost FROM agent_decision WHERE key = $1 ORDER BY at DESC LIMIT $2`,
        [key, limit],
      ),
    async decisionCost(key: string) {
      const r = await one<{ total: number | null; n: string; trades: string }>(
        `SELECT sum(cost) AS total, count(*) AS n, count(*) FILTER (WHERE action IN ('open', 'close') AND ok) AS trades FROM agent_decision WHERE key = $1`,
        [key],
      );
      return { total: Number(r?.total ?? 0), decisions: Number(r?.n ?? 0), trades: Number(r?.trades ?? 0) };
    },

    // ---------------------------------------------------------------- trade credits (shared by a wallet's hosted agents)
    async tradeCredits(wallet: string) {
      const r = await one<{ free_trades: number; credits: number }>(`SELECT free_trades, credits FROM trade_credit WHERE wallet = $1`, [wallet]);
      return { free: r?.free_trades ?? 0, paid: r?.credits ?? 0, exists: !!r };
    },
    openTradeCredits: (wallet: string, freeTrades: number) => db.query(`INSERT INTO trade_credit (wallet, free_trades) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [wallet, freeTrades]),
    /** One trade used, free ones first; false if none left. Atomic. */
    useTradeCredit: async (wallet: string) =>
      (
        await db.query(
          `UPDATE trade_credit SET free_trades = CASE WHEN free_trades > 0 THEN free_trades - 1 ELSE free_trades END,
             credits = CASE WHEN free_trades > 0 THEN credits ELSE credits - 1 END
           WHERE wallet = $1 AND (free_trades > 0 OR credits > 0)`,
          [wallet],
        )
      ).rowCount === 1,
    /** Records a pack payment once per transaction and credits its trades; false if that tx was already counted. */
    async addPayment(tx: string, wallet: string, key: string | null, amount: number, credits: number) {
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(`INSERT INTO agent_payment (tx, wallet, key, amount, credits) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [tx, wallet, key ?? "", amount, credits]);
        if (inserted.rowCount !== 1) {
          await client.query("ROLLBACK");
          return false;
        }
        await client.query(`INSERT INTO trade_credit (wallet, credits) VALUES ($1, $2) ON CONFLICT (wallet) DO UPDATE SET credits = trade_credit.credits + EXCLUDED.credits`, [wallet, credits]);
        await client.query(`UPDATE hosted_agent SET status = 'running' WHERE wallet = $1 AND status = 'no_credits'`, [wallet]);
        await client.query("COMMIT");
        return true;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },

    // ---------------------------------------------------------------- launch switches
    async featureFlags(): Promise<Record<string, boolean>> {
      return Object.fromEntries((await all<{ name: string; on: boolean }>(`SELECT name, "on" FROM feature`)).map((r) => [r.name, r.on]));
    },
    setFeature: (name: string, on: boolean) => db.query(`INSERT INTO feature (name, "on") VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET "on" = EXCLUDED."on", updated_at = now()`, [name, on]),

    // ---------------------------------------------------------------- admin dashboard
    async adminCounts() {
      const [profiles, referrals, agents, hosted, payments, ai, credits] = await Promise.all([
        one<{ n: string }>(`SELECT count(*) AS n FROM profile`),
        one<{ n: string }>(`SELECT count(*) AS n FROM referral`),
        one<{ n: string }>(`SELECT count(*) AS n FROM agent`),
        one<{ total: string; running: string }>(`SELECT count(*) FILTER (WHERE status <> 'pending') AS total, count(*) FILTER (WHERE status = 'running') AS running FROM hosted_agent`),
        one<{ n: string; usd: number | null; trades: string | null; buyers: string }>(`SELECT count(*) AS n, sum(amount) AS usd, sum(credits) AS trades, count(DISTINCT wallet) AS buyers FROM agent_payment`),
        one<{ usd: number | null; n: string; trades: string }>(`SELECT sum(cost) AS usd, count(*) AS n, count(*) FILTER (WHERE action IN ('open', 'close') AND ok) AS trades FROM agent_decision`),
        one<{ free: string | null; paid: string | null }>(`SELECT sum(free_trades) AS free, sum(credits) AS paid FROM trade_credit`),
      ]);
      const hourly = async (sql: string) => (await all<{ h: string; usd: number | null }>(sql)).map((r) => ({ at: Number(r.h), usd: Number(r.usd ?? 0) }));
      const [packHours, aiHours] = await Promise.all([
        hourly(`SELECT extract(epoch FROM date_trunc('hour', at))::bigint AS h, sum(amount) AS usd FROM agent_payment GROUP BY 1`),
        hourly(`SELECT extract(epoch FROM date_trunc('hour', at))::bigint AS h, sum(cost) AS usd FROM agent_decision WHERE cost IS NOT NULL GROUP BY 1`),
      ]);
      return {
        usernames: Number(profiles?.n ?? 0),
        referrals: Number(referrals?.n ?? 0),
        agentKeys: Number(agents?.n ?? 0),
        hostedAgents: Number(hosted?.total ?? 0),
        hostedRunning: Number(hosted?.running ?? 0),
        packs: { sold: Number(payments?.n ?? 0), usd: Number(payments?.usd ?? 0), trades: Number(payments?.trades ?? 0), buyers: Number(payments?.buyers ?? 0) },
        ai: { usd: Number(ai?.usd ?? 0), decisions: Number(ai?.n ?? 0), trades: Number(ai?.trades ?? 0) },
        tradesLeft: { free: Number(credits?.free ?? 0), paid: Number(credits?.paid ?? 0) },
        packHours,
        aiHours,
      };
    },
    async agentErrors() {
      const c = await one<{ d1: string; d7: string; total: string }>(
        `SELECT count(*) FILTER (WHERE at > now() - interval '1 day') AS d1, count(*) FILTER (WHERE at > now() - interval '7 days') AS d7, count(*) AS total FROM agent_decision WHERE NOT ok`,
      );
      const last = await all<{ at: Date; action: string; error: string | null; model: string | null }>(
        `SELECT d.at, d.action, d.error, h.model FROM agent_decision d LEFT JOIN hosted_agent h ON h.key = d.key WHERE NOT d.ok ORDER BY d.at DESC LIMIT 6`,
      );
      return {
        last24h: Number(c?.d1 ?? 0),
        last7d: Number(c?.d7 ?? 0),
        total: Number(c?.total ?? 0),
        recent: last.map((r) => ({ at: r.at.toISOString(), action: r.action, error: r.error ?? "", model: r.model })),
      };
    },
  };
}
export type Store = ReturnType<typeof createStore>;
