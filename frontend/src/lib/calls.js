import { API_URL, CLUSTER, requestJson } from "./backend.js";

// Calls (KOLs / communities that bring people). A link is <origin>/?call=<code>; the code waits in this browser until
// the person signs in, then the indexer records which call brought them (once, before any trade). Email logins need
// no signature (the Privy token proves the wallet); wallet logins sign `callMessage`, which must match the indexer's
// byte for byte.
const KEY = "tb-call";
const CODE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
// Answers that settle the matter: keep the code only when trying again could still work.
const FINAL = new Set(["ALREADY_ATTRIBUTED", "ALREADY_TRADING", "HAS_EVM_WALLET", "UNKNOWN_CALL", "CALL_INACTIVE", "attributed"]);

/** Keeps ?call=… from the URL (first one wins) and removes it from the address bar. */
export function captureCall() {
  try {
    const url = new URL(location.href);
    const code = url.searchParams.get("call")?.trim().toLowerCase();
    if (!code) return;
    if (CODE.test(code) && !localStorage.getItem(KEY)) localStorage.setItem(KEY, code);
    url.searchParams.delete("call");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  } catch {
    // private mode or no storage: the link is lost, nothing breaks
  }
}

export const pendingCall = () => {
  try { return localStorage.getItem(KEY); } catch { return null; }
};
const settle = (result) => {
  if (!FINAL.has(result)) return;
  try { localStorage.removeItem(KEY); } catch { /* nothing stored */ }
};

export const callMessage = (wallet, code, issuedAt) =>
  ["TradrBot call", `I came from: ${code}`, `Wallet: ${wallet}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`, `Cluster: ${CLUSTER}`].join("\n");

/** Wallet login with a pending call: one free signature, then the indexer records it. Best effort, never throws. */
export async function acceptCall(wallet) {
  const code = pendingCall();
  if (!code || !wallet?.user) return null;
  try {
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await wallet.signMessage(callMessage(wallet.user, code, issuedAt));
    await requestJson(`${API_URL}/api/identity/attribute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: wallet.user, call: code, issuedAt, signature }),
    });
    settle("attributed");
    return "attributed";
  } catch (e) {
    settle(e?.code);
    return e?.code ?? null; // 4001 (declined): the code stays for the next sign-in
  }
}

/** Email login: the Privy identity token joins email + wallets to one person, with the pending call if any. */
export async function sendPrivyIdentity(identityToken) {
  try {
    const r = await requestJson(`${API_URL}/api/identity/privy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityToken, call: pendingCall() ?? undefined }),
    });
    settle(r?.callResult);
    return r;
  } catch {
    return null; // the login itself already worked
  }
}
