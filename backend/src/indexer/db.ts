/**
 * Postgres. Same tables as the EVM indexer, simpler (no reorg machinery: ingestion is at `confirmed` and each
 * transaction is applied atomically with the cursor). Amounts NUMERIC (bigint as text both ways), times unix seconds.
 * Chain-derived tables live in DATABASE_SCHEMA (drop it to re-index); what the API writes (profiles, referrals, agents,
 * hosted agents, switches) lives in `<schema>_offchain` (store.ts) and survives re-indexing. Both are on the search path.
 */
import pg from "pg";

import { env } from "../shared/config.js";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function openDb(): Db {
  const schema = env("DATABASE_SCHEMA", "tradrbot");
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("DATABASE_SCHEMA must be a plain identifier");
  const pool = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 10, options: `-c search_path=${schema},${schema}_offchain` });
  pool.on("error", (e) => console.error(`[db] ${e.message}`));
  return pool;
}

export async function migrate(db: Db) {
  const schema = env("DATABASE_SCHEMA", "tradrbot");
  const client = await db.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}; CREATE SCHEMA IF NOT EXISTS ${schema}_offchain`);
    await client.query(`SET search_path = ${schema}; ${SCHEMA}`);
    await client.query(`SET search_path = ${schema}_offchain; ${OFFCHAIN}`);
    await client.query("RESET search_path");
  } finally {
    client.release();
  }
}

const N = "NUMERIC(40,0)";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS cursor (id INT PRIMARY KEY, signature TEXT NOT NULL, slot BIGINT NOT NULL, block_time BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS processed_tx (signature TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS skipped_tx (signature TEXT PRIMARY KEY, error TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS position (
  id ${N} PRIMARY KEY, address TEXT NOT NULL, "user" TEXT NOT NULL, market INT NOT NULL, is_long BOOLEAN NOT NULL, margin ${N} NOT NULL,
  leverage INT NOT NULL, notional ${N} NOT NULL, entry_price ${N} NOT NULL, liq_buffer_bps INT NOT NULL, agent BOOLEAN NOT NULL, signer TEXT,
  status TEXT NOT NULL, opened_at BIGINT NOT NULL, open_tx TEXT NOT NULL,
  exit_price ${N}, payout ${N}, loss ${N}, fee ${N}, pnl ${N}, points ${N}, bonus_points ${N}, closed_at BIGINT, close_tx TEXT
);
CREATE INDEX IF NOT EXISTS position_user ON position ("user", status);
CREATE INDEX IF NOT EXISTS position_closed ON position (closed_at);
CREATE INDEX IF NOT EXISTS position_market_opened ON position (market, opened_at);

CREATE TABLE IF NOT EXISTS trader (
  address TEXT PRIMARY KEY, trades INT NOT NULL DEFAULT 0, open INT NOT NULL DEFAULT 0, wins INT NOT NULL DEFAULT 0,
  losses INT NOT NULL DEFAULT 0, liquidations INT NOT NULL DEFAULT 0, volume ${N} NOT NULL DEFAULT 0,
  realized_pnl ${N} NOT NULL DEFAULT 0, fees_paid ${N} NOT NULL DEFAULT 0, deposited ${N} NOT NULL DEFAULT 0,
  withdrawn ${N} NOT NULL DEFAULT 0, rewards ${N} NOT NULL DEFAULT 0, first_seen BIGINT NOT NULL, last_active BIGINT NOT NULL,
  first_deposit_at BIGINT, first_agent_trade_at BIGINT
);

CREATE TABLE IF NOT EXISTS transfer (
  id TEXT PRIMARY KEY, "user" TEXT NOT NULL, kind TEXT NOT NULL, amount ${N} NOT NULL, activation_fee ${N}, "to" TEXT,
  timestamp BIGINT NOT NULL, tx TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS transfer_user ON transfer ("user", timestamp);

CREATE TABLE IF NOT EXISTS queue_entry (
  index ${N} PRIMARY KEY, "user" TEXT NOT NULL, amount ${N} NOT NULL, remaining ${N} NOT NULL, paid ${N} NOT NULL,
  queued_at BIGINT NOT NULL, paid_at BIGINT, tx TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_user ON queue_entry ("user", remaining);

CREATE TABLE IF NOT EXISTS market (
  id INT PRIMARY KEY, retired BOOLEAN NOT NULL DEFAULT false, frozen_price ${N}, long_oi ${N} NOT NULL DEFAULT 0,
  short_oi ${N} NOT NULL DEFAULT 0, open INT NOT NULL DEFAULT 0, trades INT NOT NULL DEFAULT 0, volume ${N} NOT NULL DEFAULT 0,
  liquidations INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS protocol (
  id INT PRIMARY KEY, trades INT NOT NULL DEFAULT 0, open INT NOT NULL DEFAULT 0, volume ${N} NOT NULL DEFAULT 0,
  fees ${N} NOT NULL DEFAULT 0, trader_pnl ${N} NOT NULL DEFAULT 0, deposits ${N} NOT NULL DEFAULT 0,
  withdrawals ${N} NOT NULL DEFAULT 0, total_queued ${N} NOT NULL DEFAULT 0, last_heartbeat BIGINT,
  rewards_pushed ${N} NOT NULL DEFAULT 0, liquidated_margin ${N} NOT NULL DEFAULT 0
);
INSERT INTO protocol (id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY, seq ${N} NOT NULL, kind TEXT NOT NULL, "user" TEXT, market INT, position_id ${N}, is_long BOOLEAN,
  leverage INT, notional ${N}, price ${N}, amount ${N} NOT NULL, timestamp BIGINT NOT NULL, tx TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_seq ON activity (seq);
CREATE INDEX IF NOT EXISTS activity_user ON activity ("user", seq);
CREATE INDEX IF NOT EXISTS activity_kind ON activity (kind, seq);

-- Totals after each event that changes them, and each market's OI after each trade: the charts' series.
CREATE TABLE IF NOT EXISTS protocol_point (
  id TEXT PRIMARY KEY, seq ${N} NOT NULL, timestamp BIGINT NOT NULL, trader_pnl ${N} NOT NULL, fees ${N} NOT NULL, total_queued ${N} NOT NULL,
  deposits ${N} NOT NULL, withdrawals ${N} NOT NULL, rewards_pushed ${N} NOT NULL, volume ${N} NOT NULL, open INT NOT NULL,
  long_oi ${N} NOT NULL, short_oi ${N} NOT NULL
);
CREATE INDEX IF NOT EXISTS protocol_point_time ON protocol_point (timestamp, seq);
CREATE TABLE IF NOT EXISTS market_point (
  id TEXT PRIMARY KEY, seq ${N} NOT NULL, market INT NOT NULL, timestamp BIGINT NOT NULL, long_oi ${N} NOT NULL, short_oi ${N} NOT NULL
);
CREATE INDEX IF NOT EXISTS market_point_time ON market_point (market, timestamp, seq);

CREATE TABLE IF NOT EXISTS session_key (
  "user" TEXT NOT NULL, key TEXT NOT NULL, expiry BIGINT NOT NULL, revoked BOOLEAN NOT NULL, is_agent BOOLEAN NOT NULL DEFAULT false,
  registered_at BIGINT NOT NULL, PRIMARY KEY ("user", key)
);

CREATE TABLE IF NOT EXISTS reward (round ${N} NOT NULL, "user" TEXT NOT NULL, amount ${N} NOT NULL, at BIGINT NOT NULL, tx TEXT NOT NULL, PRIMARY KEY (round, "user"));

`;

const OFFCHAIN = `
CREATE TABLE IF NOT EXISTS referral (referee TEXT PRIMARY KEY, referrer TEXT NOT NULL, at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS referral_referrer ON referral (referrer);
CREATE TABLE IF NOT EXISTS profile (wallet TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS challenge (
  id UUID PRIMARY KEY, wallet TEXT NOT NULL, username TEXT NOT NULL, nonce TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS agent (key TEXT PRIMARY KEY, wallet TEXT NOT NULL, model TEXT NOT NULL, name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS agent_wallet ON agent (wallet);
CREATE TABLE IF NOT EXISTS hosted_agent (
  key TEXT PRIMARY KEY, wallet TEXT NOT NULL, enc_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', model TEXT NOT NULL DEFAULT 'claude',
  name TEXT NOT NULL DEFAULT '', style TEXT NOT NULL DEFAULT 'balanced', instructions TEXT NOT NULL DEFAULT '',
  max_margin DOUBLE PRECISION NOT NULL DEFAULT 20, max_leverage INT NOT NULL DEFAULT 20, max_daily_loss DOUBLE PRECISION NOT NULL DEFAULT 50,
  last_decision_at TIMESTAMPTZ, last_prices JSONB, decisions_day TEXT, decisions_today INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hosted_agent_wallet ON hosted_agent (wallet);
CREATE TABLE IF NOT EXISTS agent_decision (
  id BIGSERIAL PRIMARY KEY, key TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now(), action TEXT NOT NULL, details JSONB, reason TEXT,
  ok BOOLEAN NOT NULL DEFAULT true, error TEXT, cost DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS agent_decision_key ON agent_decision (key, at DESC);
CREATE TABLE IF NOT EXISTS feature (name TEXT PRIMARY KEY, "on" BOOLEAN NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS trade_credit (wallet TEXT PRIMARY KEY, free_trades INT NOT NULL DEFAULT 0, credits INT NOT NULL DEFAULT 0);
-- Identity (identity.ts): one person across chains and logins, and which call brought them. Never re-indexed.
CREATE TABLE IF NOT EXISTS app_user (id UUID PRIMARY KEY, privy_id TEXT UNIQUE, email TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS user_wallet (
  chain TEXT NOT NULL CHECK (chain IN ('solana', 'evm')), address TEXT NOT NULL, user_id UUID NOT NULL REFERENCES app_user (id),
  proof TEXT NOT NULL CHECK (proof IN ('signature', 'import', 'privy')), message TEXT, signature TEXT,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (chain, address)
);
CREATE INDEX IF NOT EXISTS user_wallet_user ON user_wallet (user_id);
CREATE TABLE IF NOT EXISTS call_partner (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, share_bps INT NOT NULL CHECK (share_bps BETWEEN 0 AND 10000),
  payout_chain TEXT CHECK (payout_chain IN ('solana', 'evm')), payout_address TEXT, active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS attribution (
  user_id UUID PRIMARY KEY REFERENCES app_user (id), call_code TEXT NOT NULL REFERENCES call_partner (code),
  source TEXT NOT NULL CHECK (source IN ('signup', 'import')), chain TEXT NOT NULL, wallet TEXT NOT NULL, message TEXT, signature TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attribution_call ON attribution (call_code);
CREATE TABLE IF NOT EXISTS identity_log (id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), kind TEXT NOT NULL, user_id UUID, details JSONB NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS identity_log_user ON identity_log (user_id, at);
CREATE TABLE IF NOT EXISTS agent_payment (
  tx TEXT PRIMARY KEY, wallet TEXT NOT NULL, key TEXT NOT NULL, amount DOUBLE PRECISION NOT NULL, credits INT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

/** NUMERIC/BIGINT columns come back as strings. */
export const big = (v: string | number | null | undefined) => (v === null || v === undefined ? 0n : BigInt(v));
