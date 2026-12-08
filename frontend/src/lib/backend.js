const env = import.meta.env ?? {};
const url = (value, fallback) => (value || fallback).replace(/\/$/, "");

export const PRICES_URL = url(env.VITE_PRICES_URL, "https://hmprices-production.up.railway.app");
export const RELAYER_URL = url(env.VITE_RELAYER_URL, "http://127.0.0.1:8091");
export const API_URL = url(env.VITE_API_URL, "http://127.0.0.1:8096");
// "mainnet-beta" or "devnet": the wallet chain, the explorer links and the relayer's /config must all agree on it.
export const CLUSTER = env.VITE_CLUSTER || "devnet";
// The cluster's public RPC: wallets (Privy) and the agents' MCP config use it, and it carries the websocket.
export const PUBLIC_RPC_URL = CLUSTER === "mainnet-beta" ? "https://api.mainnet-beta.solana.com" : `https://api.${CLUSTER}.solana.com`;
// The app's own reads (accounts, balances, blockhash): our relayer's read-only proxy when set, which is much faster.
export const RPC_URL = url(env.VITE_RPC_URL, PUBLIC_RPC_URL);
export const NETWORK_NAME = CLUSTER === "mainnet-beta" ? "Solana" : `Solana ${CLUSTER[0].toUpperCase()}${CLUSTER.slice(1)}`;

/** Solscan page of an account (`kind` "account") or a transaction ("tx"), on this build's cluster. */
export const explorerUrl = (kind, value) => `https://solscan.io/${kind}/${value}${CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`}`;

export async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error ?? body.message ?? `HTTP ${response.status}`);
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return body;
}

// Testnet builds only (VITE_TESTNET=1): the relayer sends test USDG to the connected wallet, once a day.
export const TESTNET = env.VITE_TESTNET === "1";
export const claimTestUsdg = (address) =>
  requestJson(`${RELAYER_URL}/faucet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address }) });
