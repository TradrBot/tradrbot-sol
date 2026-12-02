import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getU64Encoder,
  getUtf8Encoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { fetchSysvarClock } from "@solana/sysvars";
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  TRADRBOT_SOLANA_PROGRAM_ADDRESS,
  fetchConfig,
  fetchMaybeSession,
  fetchMaybeUserAccount,
  fetchUserAccount,
  fetchPosition,
  fetchSession,
  findConfigPda,
  findMarketPda,
  findSessionPda,
  findUserAccountPda,
  getClosePositionInstructionAsync,
  getDepositInstructionAsync,
  getOpenPositionInstructionAsync,
  getRegisterSessionInstructionAsync,
  getRevokeSessionInstruction,
  getWithdrawInstructionAsync,
} from "@tradrbot/solana-client";
import { API_URL, CLUSTER, RELAYER_URL, RPC_URL, requestJson } from "./backend.js";
import { isAddress } from "./dashboardData.js";

const SESSION_STORAGE_KEY = "tb.solana.session-key.v1";
// Program constants (constants.rs).
const USDG_DECIMALS = 6;
const SESSION_MAX_DURATION = 7n * 86_400n;
// Solana's cluster clock can trail wall time by seconds: `signed_at` must not be ahead of it (IntentExpired) and the
// fill price must be published at or after it, so trades are stamped with the on-chain clock minus this margin.
export const SIGNED_AT_MARGIN = 2n;

export const REJECT_MESSAGES = {
  BadRequest: "The request is invalid.", InvalidSigner: "Your session expired or was revoked. Connect it again.",
  IntentExpired: "The request expired. Try again.", TradingIsPaused: "Trading is paused.",
  MarketNotListed: "This market is not available yet.", MarketIsRetired: "This market was retired.",
  InvalidLeverage: "Choose leverage within this market's limits.", InvalidSize: "The position size is outside this market's limits.",
  InsufficientBalance: "Insufficient available balance. Deposit USDG to continue.", OiCapExceeded: "Open interest is full on this side.",
  NoPrice: "No fresh price is available. Try again.", StalePrice: "No fresh price is available. Try again.", PriceTooOld: "The price is stale. Try again.",
  PriceUncertain: "Price confidence is too wide. Wait a few seconds.", PriceJump: "The price moved too quickly. Try again.",
  PriceLimitExceeded: "The price moved beyond your tolerance.", PositionNotFound: "This position no longer exists.",
  NotPositionOwner: "This position belongs to another wallet.", PositionLiquidatable: "The position crossed liquidation and will be closed by the liquidator.",
  BelowMinimum: "The amount is below the protocol minimum.", InvalidExpiry: "The session duration is invalid.",
  NotActivated: "Deposit first: one-click trading starts after your first deposit.",
  NoUsdgAccount: "That wallet has no USDG account yet. Withdraw to a wallet that has held USDG.",
  TooManySessions: "This wallet already has two trading sessions. Turn one off in Settings first.",
  WouldNotFill: "The price moved past your limit. Try again.",
  Busy: "The relayer is busy. Try again in a moment.",
  RateLimited: "Too many requests. Wait a moment.", Timeout: "The relayer took too long. Refresh your account before trying again.",
  Unknown: "The request failed. Try again.",
};

export class RelayerError extends Error {
  constructor(code, detail) {
    super(REJECT_MESSAGES[code] ?? detail ?? REJECT_MESSAGES.Unknown);
    this.name = "RelayerError";
    this.code = code ?? "Unknown";
    this.detail = detail;
  }
}

// What the app signs is built from these, never from the relayer's /config: a compromised relayer must not be able to
// point a wallet signature at another program or mint. /config has to agree with them or trading stays off.
const env = import.meta.env ?? {};
export const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const TRUSTED = {
  cluster: CLUSTER,
  programId: TRADRBOT_SOLANA_PROGRAM_ADDRESS,
  collateralMint: address(env.VITE_COLLATERAL_MINT || "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH"),
};

/** Throws unless /config points at the trusted cluster, program and collateral. */
export function assertTrustedConfig(config, trusted = TRUSTED) {
  const problems = [
    config?.cluster === trusted.cluster || "cluster",
    config?.programId === trusted.programId || "program",
    config?.collateralMint === trusted.collateralMint || "collateral",
    config?.tokenProgram === TOKEN_2022 || "token program",
    isAddress(config?.relayer) || "relayer",
  ].filter((p) => p !== true);
  if (problems.length) throw new Error(`The relayer config does not match the TradrBot program (${problems.join(", ")}). Trading is disabled; please reload later.`);
  return config;
}

// USDG has 6 decimals; the UI works in whole USDG.
export function toUnits(amount) {
  const [whole, fraction] = Number(amount).toFixed(USDG_DECIMALS).split(".");
  if (!/^\d+$/.test(whole)) throw new RelayerError("BadRequest");
  return BigInt(whole) * 10n ** BigInt(USDG_DECIMALS) + BigInt(fraction);
}
export const fromUnits = (raw) => Number(raw ?? 0) / 10 ** USDG_DECIMALS;

// /config sends market amounts in raw USDG units.
export function normalizeConfig(config) {
  const markets = config.markets.map((m) => ({ ...m, minMargin: fromUnits(m.minMargin), minNotional: fromUnits(m.minNotional), maxNotional: fromUnits(m.maxNotional) }));
  return { ...config, markets };
}

export async function loadConfig() {
  return normalizeConfig(assertTrustedConfig(await requestJson(`${RELAYER_URL}/config`)));
}

let rpcClient;
const rpc = () => (rpcClient ??= createSolanaRpc(RPC_URL));
// RPC reads default to "finalized", ~13 s behind: counters read for a trade would be stale and lose every race.
const FRESH = { commitment: "confirmed" };

const u64 = (value) => getU64Encoder().encode(BigInt(value));
const pda = async (seeds) => (await getProgramDerivedAddress({ programAddress: TRUSTED.programId, seeds }))[0];
// Seeds without a Codama PDA helper: a position hangs off its owner's own counter, its queue slots off the position.
export const positionAddress = (owner, nonce) => pda([getUtf8Encoder().encode("position"), getAddressEncoder().encode(owner), u64(nonce)]);
export const queueAddress = (positionId, slot) => pda([getUtf8Encoder().encode("queue"), u64(positionId), Uint8Array.of(slot)]);
const first = async (found) => (await found)[0];
const configAddress = () => first(findConfigPda());
const userAccountAddress = (owner) => first(findUserAccountPda({ owner }));
const sessionAddress = (user, key) => first(findSessionPda({ user, key }));
const marketAddress = (id) => first(findMarketPda({ id }));
export const tokenAccount = (owner) => first(findAssociatedTokenPda({ owner, mint: TRUSTED.collateralMint, tokenProgram: TOKEN_2022 }));

/** A recent blockhash and the cluster's own clock, read together before every transaction. */
async function chainContext() {
  const [{ value: lifetime }, clock] = await Promise.all([
    rpc().getLatestBlockhash(FRESH).send(),
    fetchSysvarClock(rpc(), FRESH),
  ]);
  return { lifetime, now: clock.unixTimestamp };
}

/**
 * The transaction as the relayer receives it: the relayer pays the fee (users never need SOL) and co-signs later;
 * every other signer in the instructions (wallet or session key) signs here. Base64 wire format.
 */
export async function buildTransaction(relayer, lifetime, instructions) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(relayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(message));
}

async function submit(tx, onStatus) {
  onStatus?.("submitted");
  const result = await requestJson(`${RELAYER_URL}/tx`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx }) }).catch((error) => {
    throw new RelayerError(error.code, error.message);
  });
  if (result.status === "rejected" || result.status === "failed") throw new RelayerError(result.code, result.message);
  onStatus?.("executed");
  return result;
}

// The relayer only co-signs with an explicit compute limit (it bounds the fee it pays); no priority fee is set.
const CU_LIMIT = 300_000;
const computeLimit = () => ({
  programAddress: address("ComputeBudget111111111111111111111111111111"),
  data: Uint8Array.of(2, ...new Uint8Array(new Uint32Array([CU_LIMIT]).buffer)),
});

async function send(config, buildInstructions, onStatus) {
  onStatus?.("queued");
  const relayer = createNoopSigner(address(config.relayer));
  const { lifetime, now } = await chainContext();
  const instructions = [computeLimit(), ...(await buildInstructions(relayer, now))];
  return submit(await buildTransaction(relayer, lifetime, instructions), onStatus);
}

export function priceLimit(quote, { isLong, closing = false, slippageBps = 50 }) {
  if (!quote) throw new RelayerError("NoPrice");
  const exponent = 18 + Number(quote.expo);
  const wad = exponent >= 0 ? BigInt(quote.price) * 10n ** BigInt(exponent) : BigInt(quote.price) / 10n ** BigInt(-exponent);
  const buying = closing ? !isLong : isLong;
  return buying ? (wad * BigInt(10_000 + slippageBps)) / 10_000n : (wad * BigInt(10_000 - slippageBps)) / 10_000n;
}

// ---------------------------------------------------------------- session keys

// One slot per wallet, so switching wallets never forgets (and strands) another wallet's live key. Only the 32-byte
// seed is kept: the signer is rebuilt from it.
const sessionSlot = (user) => `${SESSION_STORAGE_KEY}:${user}`;

export function readStoredSessionKey(user) {
  try {
    const stored = JSON.parse(localStorage.getItem(sessionSlot(user)));
    return stored?.user === user && stored.seed && stored.address ? stored : null;
  } catch { return null; }
}

function storeSessionKey({ user, address: key, seed, expiry }) {
  try { localStorage.setItem(sessionSlot(user), JSON.stringify({ user, address: key, seed, expiry })); } catch { /* this tab only */ }
}

export function clearSessionKey(user) {
  try { if (user) localStorage.removeItem(sessionSlot(user)); } catch { /* nothing stored */ }
}

/** A fresh ed25519 key: its seed (base58) and address. */
export async function createSessionKey() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  return { seed: getBase58Decoder().decode(seed), address: signer.address };
}

/** The standard 64-byte Solana secret key (seed + public key) in base58, for agents that import the key. */
export function secretKeyOf({ seed, address: key }) {
  return getBase58Decoder().decode(new Uint8Array([...getBase58Encoder().encode(seed), ...getAddressEncoder().encode(key)]));
}

const signers = new Map();
export function sessionSigner({ seed }) {
  if (!signers.has(seed)) signers.set(seed, createKeyPairSignerFromPrivateKeyBytes(getBase58Encoder().encode(seed)));
  return signers.get(seed);
}

/** Whether `key` can trade for `user` now: its session exists, hasn't expired and wasn't revoked (epoch). */
export async function isValidSessionKey(user, key) {
  const [session, account] = await Promise.all([
    fetchMaybeSession(rpc(), await sessionAddress(user, key), FRESH),
    fetchMaybeUserAccount(rpc(), await userAccountAddress(user), FRESH),
  ]);
  return session.exists && account.exists && session.data.expiry * 1000n > BigInt(Date.now()) && session.data.epoch === account.data.sessionEpoch;
}

/** Registers `key` for the longest allowed time; the wallet signs. Needs an activated account (first deposit done). */
export async function authorizeSessionKey(config, wallet, key, onStatus) {
  let expiry;
  const result = await send(config, async (relayer, now) => {
    expiry = now + SESSION_MAX_DURATION - 120n;
    return [await getRegisterSessionInstructionAsync({ payer: relayer, user: wallet.signer, key, expiry })];
  }, onStatus);
  return { ...result, expiry: Number(expiry) };
}

/** A new browser session key, registered by one wallet signature and kept in this browser. */
export async function registerSession(config, wallet, onStatus) {
  const key = await createSessionKey();
  const { expiry } = await authorizeSessionKey(config, wallet, key.address, onStatus);
  const session = { user: wallet.user, address: key.address, seed: key.seed, expiry };
  storeSessionKey(session);
  return session;
}

/** Revokes one session key on-chain (the wallet signs; the rent goes back to whoever paid it). */
export async function revokeSessionKey(config, wallet, key) {
  const session = await sessionAddress(wallet.user, key);
  const { data } = await fetchSession(rpc(), session, FRESH);
  return send(config, async () => [getRevokeSessionInstruction({ user: wallet.signer, session, rentPayer: data.rentPayer })]);
}

// ---------------------------------------------------------------- money (wallet signs)

export function deposit(config, wallet, amount, onStatus) {
  return send(config, async (relayer) => [await getDepositInstructionAsync({
    payer: relayer, user: wallet.signer, userToken: await tokenAccount(wallet.user), vault: await tokenAccount(await configAddress()),
    collateralMint: TRUSTED.collateralMint, tokenProgram: TOKEN_2022, amount: toUnits(amount),
  })], onStatus);
}

/** Withdraws to `owner`'s USDG account (the wallet's own by default), creating it first if it doesn't exist. */
// Only to an existing USDG account: the relayer never pays to create one (its owner could close it and keep the rent).
export function withdraw(config, wallet, amount, onStatus, owner = wallet.user) {
  return send(config, async () => {
    const to = await tokenAccount(owner);
    if ((await rpc().getAccountInfo(to, { ...FRESH, encoding: "base64" }).send()).value == null) throw new RelayerError("NoUsdgAccount");
    return [await getWithdrawInstructionAsync({ user: wallet.signer, to, vault: await tokenAccount(await configAddress()), collateralMint: TRUSTED.collateralMint, tokenProgram: TOKEN_2022, amount: toUnits(amount) })];
  }, onStatus);
}

// ---------------------------------------------------------------- trades (session key signs)

// A position sits at a PDA of its owner's counter, read while the trade is built: if the same wallet opens twice at
// once, the later one is rejected and rebuilt (signed again by the session key). Other traders never interfere.
const COUNTER_RACES = new Set(["ConstraintSeeds"]);
export async function withCounterRetry(attempt, tries = 3) {
  for (let n = 1; ; n++) {
    try { return await attempt(); }
    catch (error) { if (!COUNTER_RACES.has(error.code) || n >= tries) throw error; }
  }
}

function marketFor(config, id) {
  const market = config.markets.find((m) => m.id === id);
  if (!market?.listed) throw new RelayerError("MarketNotListed");
  return market;
}

export function openPosition(config, { user, session, instrumentId, isLong, margin, leverage, quote, slippageBps = 50, onStatus }) {
  const market = marketFor(config, instrumentId);
  return withCounterRetry(async () => {
    let id, position;
    const result = await send(config, async (relayer, now) => {
      const authority = await sessionSigner(session);
      const userAccount = await userAccountAddress(user);
      const [{ data: u }, { data: c }] = await Promise.all([fetchUserAccount(rpc(), userAccount, FRESH), fetchConfig(rpc(), await configAddress(), FRESH)]);
      id = c.nextPositionId; // a guess for the optimistic row; the relayer's answer wins
      position = await positionAddress(user, u.positionNonce);
      return [await getOpenPositionInstructionAsync({
        executor: relayer, authority, market: await marketAddress(instrumentId), userAccount,
        session: await sessionAddress(user, authority.address), position, priceUpdate: address(market.priceAccount),
        user, isLong, margin, leverage, priceLimit: priceLimit(quote, { isLong, slippageBps }), signedAt: now - SIGNED_AT_MARGIN,
      })];
    }, onStatus);
    return { ...result, positionId: String(result.positionId ?? id), position };
  });
}

/** `position` is the position's account address (the API returns it with each position). */
export function closePosition(config, { session, position, isLong, quote, slippageBps = 50, onStatus }) {
  return send(config, async (relayer, now) => {
    const authority = await sessionSigner(session);
    const { data: p } = await fetchPosition(rpc(), address(position), FRESH);
    const close = await getClosePositionInstructionAsync({
      executor: relayer, authority, market: await marketAddress(p.market), userAccount: await userAccountAddress(p.owner),
      session: await sessionAddress(p.owner, authority.address), position: address(position), rentPayer: p.rentPayer, priceUpdate: address(marketFor(config, p.market).priceAccount),
      priceLimit: priceLimit(quote, { isLong, closing: true, slippageBps }), signedAt: now - SIGNED_AT_MARGIN,
    });
    // The position's two queue slots, used only if the pool can't pay the win in full.
    const slots = await Promise.all([queueAddress(p.id, 0), queueAddress(p.id, 1)]);
    return [{ ...close, accounts: [...close.accounts, ...slots.map((slot) => ({ address: slot, role: AccountRole.WRITABLE }))] }];
  }, onStatus);
}

// ---------------------------------------------------------------- reads

async function walletUsdg(user) {
  const balance = await rpc().getTokenAccountBalance(await tokenAccount(user), FRESH).send().catch(() => null);
  return balance?.value.uiAmountString ?? "0"; // no USDG account yet: nothing to deposit
}

async function isActivated(user) {
  const account = await fetchMaybeUserAccount(rpc(), await userAccountAddress(user), FRESH);
  return account.exists && account.data.activated;
}

export async function fetchProtocolData(user) {
  // Protocol totals are extras: if they fail, the user's own account still refreshes (they come back null).
  const optional = (url) => requestJson(url).catch(() => null);
  const [account, positions, history, markets, stats, walletCollateral, activated] = await Promise.all([
    requestJson(`${API_URL}/api/account/${user}`), requestJson(`${API_URL}/api/positions/${user}`),
    requestJson(`${API_URL}/api/history/${user}`), requestJson(`${API_URL}/api/markets`),
    optional(`${API_URL}/api/stats`), walletUsdg(user), isActivated(user).catch(() => null),
  ]);
  return { account, positions, history: history.items, historyNext: history.next, markets, stats, walletCollateral, activated };
}

export async function fetchPreview(positionId) { return requestJson(`${API_URL}/api/preview/${positionId}`); }
