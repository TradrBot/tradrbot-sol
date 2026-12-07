/**
 * Process configuration from the environment. Every service reads the same names; see .env.example.
 * Market names and Pyth feeds are a static table (the program only knows ids and feed ids): the prices service needs
 * them without an RPC, and the other services join them with the on-chain `Market` accounts by id.
 */
import type { Address } from "@solana/kit";
import { TRADRBOT_SOLANA_PROGRAM_ADDRESS } from "@tradrbot/solana-client";

export function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing ${name}`);
}

export const envNumber = (name: string, fallback: number) => {
  const n = Number(env(name, String(fallback)));
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};

export const envBigInt = (name: string, fallback: bigint) => BigInt(env(name, fallback.toString()));

export type Cluster = "localnet" | "devnet" | "mainnet";

export function cluster(): Cluster {
  const c = env("CLUSTER", "localnet");
  if (c !== "localnet" && c !== "devnet" && c !== "mainnet") throw new Error(`invalid CLUSTER: ${c}`);
  return c;
}

/** The program the generated client (and its PDA defaults, like the event authority) was built for. */
export const programId = (): Address => TRADRBOT_SOLANA_PROGRAM_ADDRESS;

/**
 * Where on-chain prices come from. "fair" (default): the fair oracle's signed prices (`post_price`, one SignedPrice
 * PDA per feed), with HERMES_URL pointing at the fair-oracle service. "pyth": Pyth push-oracle accounts and Hermes.
 */
export type OracleMode = "fair" | "pyth";
export function oracleMode(): OracleMode {
  const m = env("ORACLE", "fair");
  if (m !== "fair" && m !== "pyth") throw new Error(`invalid ORACLE: ${m}`);
  return m;
}

export type MarketInfo = { id: number; name: string; feedId: string; equity: boolean };

/** Feed ids are the Pyth price feed ids (hex, no 0x), the same on every cluster. */
export const MARKETS: readonly MarketInfo[] = [
  { id: 0, name: "BTC/USD", feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", equity: false },
  { id: 1, name: "ETH/USD", feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", equity: false },
  { id: 2, name: "SOL/USD", feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", equity: false },
  { id: 100, name: "SPY/USD", feedId: "19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5", equity: true },
  { id: 101, name: "TSLA/USD", feedId: "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1", equity: true },
];

export const marketInfo = (id: number) => MARKETS.find((m) => m.id === id);
export const marketName = (id: number) => marketInfo(id)?.name ?? String(id);
