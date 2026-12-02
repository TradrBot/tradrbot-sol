import { API_URL, CLUSTER, requestJson } from "./backend";

// The admin dashboard's API (backend/indexer/src/api/admin.ts). Only the team's wallets get a token.
const KEY = "tb.admin.token";

export function adminMessage(wallet, issuedAt) {
  return ["TradrBot admin", `Wallet: ${wallet}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`, `Cluster: ${CLUSTER}`].join("\n");
}

/** The saved token for this wallet, if it hasn't expired. */
export function savedToken(wallet) {
  try {
    const t = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    return t && t.wallet === wallet && t.expiresAt > Date.now() / 1000 ? t.token : null;
  } catch {
    return null;
  }
}

export function forgetToken() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing saved */
  }
}

/** One free signature: proves the wallet is on the team and gets a token for 12 hours. */
export async function adminSignIn(wallet) {
  const user = wallet.user;
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await wallet.signMessage(adminMessage(user, issuedAt));
  const res = await requestJson(`${API_URL}/api/admin/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: user, issuedAt, signature }) });
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ wallet: user, token: res.token, expiresAt: res.expiresAt }));
  } catch {
    /* signs in again next time */
  }
  return res.token;
}

const auth = (token) => ({ authorization: `Bearer ${token}` });
export const fetchAdminMetrics = (token, range = "30d") => requestJson(`${API_URL}/api/admin/metrics?range=${range}`, { headers: auth(token) });
export const setAdminFeature = (token, name, on) =>
  requestJson(`${API_URL}/api/admin/features`, { method: "POST", headers: { ...auth(token), "content-type": "application/json" }, body: JSON.stringify({ name, on }) });
