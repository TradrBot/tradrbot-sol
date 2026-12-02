import { API_URL, CLUSTER, requestJson } from "./backend.js";
import { isAddress } from "./dashboardData.js";

// TradrBot referrals. A link is <origin>/trade?ref=<username or address>; the code waits in this browser until the invited
// wallet connects and accepts with a free signature (POST /api/referrals). Must match the indexer's
// referrals rules message byte for byte.
const KEY = "tb-ref";

export const REFERRAL_RULES = { bonus: 5_000, unlockAt: 1_000, sharePct: 10 };

/** Keeps ?ref=… from the URL (first one wins) and removes it from the address bar. */
export function captureReferral() {
  try {
    const url = new URL(location.href);
    const raw = url.searchParams.get("ref")?.trim();
    if (!raw) return;
    // A wallet address is case-sensitive (base58); a username is lowercase.
    const code = isAddress(raw) ? raw : raw.toLowerCase();
    if ((isAddress(code) || /^[a-z0-9][a-z0-9._-]{2,23}$/.test(code)) && !localStorage.getItem(KEY)) localStorage.setItem(KEY, code);
    url.searchParams.delete("ref");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  } catch {
    // private mode or no storage: the invite is lost, nothing breaks
  }
}

export const pendingReferral = () => {
  try { return localStorage.getItem(KEY); } catch { return null; }
};
export const clearReferral = () => {
  try { localStorage.removeItem(KEY); } catch { /* nothing stored */ }
};

// Invites land on the trading page, where the welcome card shows who invited you.
export const referralLink = (code) => `${location.origin}/trade?ref=${encodeURIComponent(code)}`;

export function referralMessage(referee, referrer, issuedAt) {
  return [
    "TradrBot referral",
    `I was invited by ${referrer}`,
    `Wallet: ${referee}`,
    `Issued: ${new Date(issuedAt * 1000).toISOString()}`,
    `Cluster: ${CLUSTER}`,
  ].join("\n");
}

/** Resolves a code (username or address) to the inviter's wallet. */
export async function resolveReferrer(code) {
  if (isAddress(code)) return code;
  const profile = await requestJson(`${API_URL}/api/profile/by-username/${encodeURIComponent(code)}`);
  return profile.wallet;
}

/** The connected wallet signs (no gas) and the indexer records who invited it. */
export async function acceptReferral({ wallet, code }) {
  const user = wallet.user;
  const referrer = await resolveReferrer(code);
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await wallet.signMessage(referralMessage(user, referrer, issuedAt));
  return requestJson(`${API_URL}/api/referrals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ referee: user, referrer: code, issuedAt, signature }),
  });
}
