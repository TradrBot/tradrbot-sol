import { API_URL, CLUSTER, requestJson } from "./backend.js";

// Read-only TradrBot API (indexer). Every amount is a decimal string (USDG with 6 decimals applied), prices are
// decimal strings, times are Unix seconds, addresses are base58.
// Full reference: https://hmindexer-production.up.railway.app/docs

const get = (path, params) => {
  const query = params ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")) : null;
  return requestJson(`${API_URL}${path}${query && [...query].length ? `?${query}` : ""}`);
};

// Fees (bps), deposit/withdraw minimums and per-market limits (leverage, margin, notional, OI caps, liquidation buffer).
export const fetchApiConfig = () => get("/api/config");

// Markets with live price, OI, caps, limits and 24h volume.
export const fetchMarkets = () => get("/api/markets");

// Protocol totals now (trades, volume, fees, house PnL, queue, bankroll).
export const fetchStats = () => get("/api/stats");

// TRADR minted per 1 USDG lost, and the tracked LP size that sets it.
export const fetchRate = () => get("/api/rate");

// Global feed, newest first. kind: comma list of open, close, liquidation, deposit, withdraw, queued, queuePaid, stake,
// unstake, claim, mint, distribution, or the shortcuts trades, transfers, staking, queue. Pass `next` back as cursor.
export const fetchActivity = ({ kind, user, market, limit, cursor } = {}) => get("/api/activity", { kind, user, market, limit, cursor });

// One wallet's realized PnL, net deposits and equity (net deposits + realized PnL) after every close and transfer.
export const fetchPnlSeries = (user, window = "all") => get(`/api/pnl/${user}`, { window });

// Opened notional per candle for the volume bars (same grid as the price candles). interval: 1m, 5m, 15m, 1h, 4h, 1d.
export const fetchVolume = (market, interval, from, to) => get("/api/volume", { market, interval, from, to });

// The house's exposure now: OI per side, leverage mix, liquidation map (±50 % of price), what ±1/2/5/10 % moves cost.
export const fetchHouse = () => get("/api/house");

// Protocol totals over time (house PnL, fees, queue, deposits, OI, per-market OI). window: 24h, 7d, 30d, all.
export const fetchStatsHistory = (window = "7d", interval) => get("/api/stats/history", { window, interval });

// TRADR supply, staking totals and rewards distributed.
export const fetchToken = () => get("/api/token");

// Rewards distributed, tokens minted and total staked per bucket.
export const fetchTokenHistory = (window = "30d", interval) => get("/api/token/history", { window, interval });

// Leaderboard v2. Omit params that have their default value (window=all, page=0, sortKey=rank).
export const fetchLeaderboardAccounts = ({ window, page, q, sortKey, sortDir } = {}) =>
  get("/api/leaderboard/accounts", { window: window === "all" ? undefined : window, page: page || undefined, q: q?.trim(), sortKey: sortKey === "rank" ? undefined : sortKey, sortDir });
export const fetchLeaderboardPositions = (window = "all") => get("/api/leaderboard/positions", { window: window === "all" ? undefined : window });

// Profiles (usernames signed by the wallet).
export const fetchProfile = (wallet) => get(`/api/profile/${wallet}`);
export const fetchProfileByUsername = (username) => get(`/api/profile/by-username/${encodeURIComponent(username)}`);

// What the wallet signs to set a username. Built here, never taken from the server: a compromised API must not be able
// to make the wallet sign something else. Must match the indexer's profiles rules byte for byte.
/** The message for a challenge; only the nonce and expiry come from the server, and both are checked. */
export function profileMessage(wallet, username, challenge) {
  const nonce = challenge?.nonce;
  const expires = String(challenge?.expires ?? "");
  if (!/^0x[0-9a-f]{64}$/i.test(nonce ?? "") || !/^\d{1,12}$/.test(expires)) throw new Error("The profile server sent an invalid challenge.");
  const seconds = Number(expires);
  const now = Date.now() / 1000;
  if (seconds < now || seconds > now + 3600) throw new Error("The profile server sent an invalid challenge.");
  return [
    "TRADR profile",
    `Wallet: ${wallet}`,
    `Username: ${username}`,
    `Nonce: ${nonce}`,
    `Expires: ${new Date(seconds * 1000).toISOString()}`,
    `Cluster: ${CLUSTER}`,
  ].join("\n");
}

/**
 * Claim or change the username: the wallet signs a one-time challenge (a plain message, no transaction).
 * Errors carry `code`: INVALID_USERNAME, USERNAME_TAKEN, INVALID_SIGNATURE, CHALLENGE_EXPIRED, CHANGE_TOO_SOON.
 */
export async function claimUsername(wallet, rawUsername) {
  const username = String(rawUsername).trim().toLowerCase(); // the server stores and signs the lowercase name
  const post = (path, method, body) => requestJson(`${API_URL}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const challenge = await post("/api/profile/challenge", "POST", { wallet: wallet.user, username });
  const signature = await wallet.signMessage(profileMessage(wallet.user, username, challenge));
  return post("/api/profile/username", "PUT", { wallet: wallet.user, username, challengeId: challenge.challengeId, signature });
}

// The wallet's TradrBot NFT: { id, image, metadata } or 404 while it has none (minted when the account activates).
// TradrBot Points: season total, rank, the current USDG round and the yield received (GET /api/points/:user).
// Results per AI model (agents grouped by the model behind them) for a period (GET /api/leaderboard/models).
export const fetchLeaderboardModels = (window = "all") => get(`/api/leaderboard/models`, { window });
export const fetchPoints = (address) => get(`/api/points/${address}`);
export const fetchBotByWallet = (address) => get(`/api/nft/wallet/${address}`);
// Liquidation points pool: { liquidated } = USD of margin liquidated platform-wide so far (tiers in lib/points.js).
export const fetchLiquidationPool = () => get("/api/points/liquidation-pool");

/** Launch switches: which of referrals, NFTs and agents are on (features.ts in the indexer). */
export const fetchFeatures = () => get("/api/features");

/** Points for posting on X: the wallet's code, what it earned, cooldown (indexer src/api/tweets.ts). */
export const fetchTweets = (address) => get(`/api/tweets/${address}`);
export const submitTweet = (wallet, url) =>
  requestJson(`${API_URL}/api/tweets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet, url }) });
