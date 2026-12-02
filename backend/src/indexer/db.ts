/**
 * Postgres. Same tables as the EVM indexer, simpler (no reorg machinery: ingestion is at `confirmed` and each
 * transaction is applied atomically with the cursor). Amounts NUMERIC (bigint as text both ways), times unix seconds.
 * `referral` is off-chain state written by the API and survives re-indexing; everything else can be rebuilt from the
 * chain by dropping the schema.
 */
import pg from "pg";

import { env } from "../shared/config.js";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function openDb(): Db {
  const schema = env("DATABASE_SCHEMA", "tradrbot");
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("DATABASE_SCHEMA must be a plain identifier");
  const pool = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 10, options: `-c search_path=${schema}` });
  pool.on("error", (e) => console.error(`[db] ${e.message}`));
  return pool;
}

export async function migrate(db: Db) {
  const schema = env("DATABASE_SCHEMA", "tradrbot");
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await db.query(SCHEMA);
}

const N = "NUMERIC(40,0)";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS cursor (id INT PRIMARY KEY, signature TEXT NOT NULL, slot BIGINT NOT NULL, block_time BIGINT NOT NULL);

CREATE TABLE IF NOT EXISTS position (
  id ${N} PRIMARY KEY, address TEXT, "user" TEXT NOT NULL, market INT NOT NULL, is_long BOOLEAN NOT NULL, margin ${N} NOT NULL,
  leverage INT NOT NULL, notional ${N} NOT NULL, entry_price ${N} NOT NULL, agent BOOLEAN NOT NULL, signer TEXT,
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

CREATE TABLE IF NOT EXISTS session_key (
  "user" TEXT NOT NULL, key TEXT NOT NULL, expiry BIGINT NOT NULL, revoked BOOLEAN NOT NULL, is_agent BOOLEAN NOT NULL DEFAULT false,
  registered_at BIGINT NOT NULL, PRIMARY KEY ("user", key)
);

CREATE TABLE IF NOT EXISTS reward (round ${N} NOT NULL, "user" TEXT NOT NULL, amount ${N} NOT NULL, at BIGINT NOT NULL, tx TEXT NOT NULL, PRIMARY KEY (round, "user"));

CREATE TABLE IF NOT EXISTS referral (referee TEXT PRIMARY KEY, referrer TEXT NOT NULL, at BIGINT NOT NULL);
`;

/** NUMERIC/BIGINT columns come back as strings. */
export const big = (v: string | number | null | undefined) => (v === null || v === undefined ? 0n : BigInt(v));
