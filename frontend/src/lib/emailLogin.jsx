// Email / Google login (Privy): the user gets a Solana wallet of their own (non-custodial, exportable) without
// installing anything. Privy's wallet is a Wallet Standard wallet, so it goes through the same `session()` as
// Phantom: the relayer pays the fees, the wallet only signs. Loaded on the first "Email, Google or X". Off without
// VITE_PRIVY_APP_ID.
import { PUBLIC_RPC_URL } from "./backend.js";
import { sendPrivyIdentity } from "./calls.js";
import { session, WALLET_CHAIN } from "./wallets.js";

export const PRIVY_APP_ID = import.meta.env?.VITE_PRIVY_APP_ID ?? "";
// The mailing list is the Robinhood app's API, shared by both apps. Not set: nothing is saved.
const SIGNUP_URL = import.meta.env?.VITE_SIGNUP_URL ?? "";
const KIND_KEY = "tb.wallet.kind";
// Google / X leave the page for the provider and come back with privy_oauth_* in the URL: what to finish on return.
const OAUTH_KEY = "tb.oauth.pending";

let mounted = null;

function mount() {
  return (mounted ??= (async () => {
    const [{ createRoot }, { createElement: h, useEffect, useRef }, privy, privySolana, kit] = await Promise.all([
      import("react-dom/client"),
      import("react"),
      import("@privy-io/react-auth"),
      import("@privy-io/react-auth/solana"),
      import("@solana/kit"),
    ]);
    // The bridge publishes Privy's latest state after every render; `ready` waits for the first one.
    let current = null;
    let onReady;
    const ready = new Promise((resolve) => { onReady = resolve; });
    const handle = (w) => {
      const account = w.standardWallet.accounts.find((a) => a.address === w.address);
      return account ? session(w.standardWallet, account) : null;
    };

    function Bridge() {
      const { ready: privyReady, authenticated, logout } = privy.usePrivy();
      const { wallets, ready: walletsReady } = privySolana.useWallets();
      const pending = useRef(null);
      const { login } = privy.useLogin({
        onError: (error) => {
          const p = pending.current;
          pending.current = null;
          p?.reject(Object.assign(new Error(error === "exited_auth_flow" ? "Login cancelled." : "Could not sign in. Try again."), { code: error === "exited_auth_flow" ? 4001 : undefined }));
        },
      });
      // Email in our own sheet (no Privy modal: it would open behind our dialog): send a code, then sign in with it.
      const emailFlow = privy.useLoginWithEmail({
        onError: (error) => {
          const p = pending.current;
          pending.current = null;
          console.warn("[privy] email", error);
          p?.reject(new Error(error === "invalid_credentials" ? "That code is not right. Check it and try again." : `Could not sign in (${error}). Try again.`));
        },
      });
      // Google / X straight to the provider (no Privy modal). Mounted on every page load too: it is what completes
      // the login when the provider sends the person back here.
      const oauthFlow = privy.useLoginWithOAuth({ onError: (error) => console.warn("[privy] oauth", error) });
      const { createWallet } = privySolana.useCreateWallet();
      const embedded = wallets.find((w) => w.standardWallet.isPrivyWallet);
      const live = useRef({});
      live.current = { authenticated, embedded, createWallet };
      useEffect(() => {
        if (!pending.current || !authenticated || !embedded) return;
        const p = pending.current;
        pending.current = null;
        const s = handle(embedded);
        if (s) p.resolve(s);
        else p.reject(new Error("Your wallet is not ready yet. Try again."));
      }, [authenticated, embedded]);
      useEffect(() => {
        if (!privyReady || !walletsReady) return;
        current = {
          authenticated,
          embedded,
          login: (methods = ["email", "google", "twitter"]) => new Promise((resolve, reject) => {
            pending.current = { resolve, reject };
            if (authenticated && embedded) {
              pending.current = null;
              const s = handle(embedded);
              if (s) resolve(s);
              else reject(new Error("Your wallet is not ready yet. Try again."));
            } else login({ loginMethods: methods });
          }),
          startOAuth: (provider) => oauthFlow.initOAuth({ provider }),
          createWallet: () => live.current.createWallet(),
          handle: () => (live.current.embedded ? handle(live.current.embedded) : null),
          sendCode: (email) => emailFlow.sendCode({ email }),
          // Signed in by code → the user's wallet. Privy usually creates it on login; if it hasn't after a moment,
          // ask for it, and never spin forever.
          loginWithCode: (code) => new Promise((resolve, reject) => {
            pending.current = { resolve, reject };
            const fail = (message) => {
              if (pending.current?.reject !== reject) return;
              pending.current = null;
              reject(new Error(message));
            };
            setTimeout(() => fail("Sign-in is taking too long. Try again, or use a wallet."), 45_000);
            // A Privy session left over (an earlier email sign-in) makes Privy refuse a new login: end it first.
            (live.current.authenticated ? logout().catch(() => {}) : Promise.resolve()).then(() => emailFlow.loginWithCode({ code })).then(
              async () => {
                for (let i = 0; i < 20 && pending.current?.reject === reject && !live.current.embedded; i++) {
                  await new Promise((r) => setTimeout(r, 200));
                  if (i === 10) await live.current.createWallet().catch(() => {}); // 2 s and still none: create it
                }
                setTimeout(() => fail("Your wallet is taking too long. Close this and sign in again."), 20_000);
              },
              (e) => { console.warn("[privy] code", e); fail(/invalid|incorrect/i.test(e?.message ?? "") ? "That code is not right. Check it and try again." : /expired/i.test(e?.message ?? "") ? "That code expired. Tap “Use another email” and get a new one." : `Could not sign in (${String(e?.message ?? e).slice(0, 80)}). Try again.`); },
            );
          }),
          logout,
        };
        onReady();
      });
      return null;
    }

    const ws = PUBLIC_RPC_URL.replace(/^http/, "ws");
    const host = document.createElement("div");
    host.id = "tb-privy";
    document.body.appendChild(host);
    createRoot(host, { onUncaughtError: (e) => console.error("[privy]", e?.message ?? e) }).render(
      h(privy.PrivyProvider, {
        appId: PRIVY_APP_ID,
        config: {
          loginMethods: ["email", "google", "twitter"],
          appearance: { theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light", accentColor: "#5b82c4", logo: `${window.location.origin}/brand/tradrbot-128.png`, landingHeader: "Sign in to TradrBot", walletChainType: "solana-only" },
          // No Privy pop-ups for signing: they would open behind the app's own dialogs (the app shows what is signed).
          embeddedWallets: { ethereum: { createOnLogin: "off" }, solana: { createOnLogin: "all-users" }, showWalletUIs: false },
          solana: { rpcs: { [WALLET_CHAIN]: { rpc: kit.createSolanaRpc(PUBLIC_RPC_URL), rpcSubscriptions: kit.createSolanaRpcSubscriptions(ws) } } },
        },
      }, h(Bridge)),
    );
    // Privy that never comes up (bad app id, blocked script): fail instead of spinning, and try afresh next time.
    const up = Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error("Email sign-in is unavailable right now. Use a wallet or try again later.")), 15_000))]);
    up.catch(() => { mounted = null; });
    return { get: () => up.then(() => current) };
  })());
}

function signedIn(s, marketing) {
  try { localStorage.setItem(KIND_KEY, "email"); } catch { /* optional */ }
  void afterLogin(s.user, marketing);
  return s;
}

/** Opens Privy (email or Google), then resolves with the app's wallet handle (like `connectWallet`). Code 4001 if closed. */
export async function loginWithEmail({ marketing }) {
  return signedIn(await (await (await mount()).get()).login(), marketing);
}

/**
 * Google or X ("twitter" for Privy): goes straight to the provider's page, which sends the person back here, where
 * finishOAuth completes the sign-in. Resolves only if the page did not leave (it normally does).
 */
export async function loginWithSocial(method, { marketing }) {
  try { sessionStorage.setItem(OAUTH_KEY, JSON.stringify({ marketing: !!marketing })); } catch { /* optional */ }
  try {
    await (await (await mount()).get()).startOAuth(method);
  } catch (e) {
    try { sessionStorage.removeItem(OAUTH_KEY); } catch { /* optional */ }
    throw e;
  }
  return new Promise(() => {}); // the page is on its way to Google / X
}

/** True on the page load that comes back from Google / X. */
export const returningFromOAuth = () => typeof location !== "undefined" && /[?&]privy_oauth_(code|state)=/.test(location.search);

/**
 * Back from Google / X: Privy completes the login from the URL; this waits for the person's wallet and returns the
 * app's wallet handle, signed in like the email login. Null if it did not complete (cancelled, expired).
 */
export async function finishOAuth() {
  if (!PRIVY_APP_ID || !returningFromOAuth()) return null;
  let marketing = false;
  try { marketing = !!JSON.parse(sessionStorage.getItem(OAUTH_KEY) ?? "{}").marketing; sessionStorage.removeItem(OAUTH_KEY); } catch { /* optional */ }
  let s = await (await mount()).get();
  for (let i = 0; i < 150 && !(s.authenticated && s.embedded); i++) {
    await new Promise((r) => setTimeout(r, 200));
    s = await (await mount()).get();
    if (i === 25 && s.authenticated && !s.embedded) await s.createWallet().catch(() => {}); // 5 s signed in, no wallet yet
  }
  // Leave a clean URL (a reload must not try the same one-time code again).
  try {
    const url = new URL(location.href);
    for (const k of [...url.searchParams.keys()]) if (k.startsWith("privy_oauth_")) url.searchParams.delete(k);
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  } catch { /* optional */ }
  const wallet = s.authenticated && s.embedded ? s.handle() : null;
  return wallet ? signedIn(wallet, marketing) : null;
}

/** Step 1 of an email sign-in typed in the app: Privy emails a 6-digit code. */
export async function sendEmailCode(email) {
  await (await (await mount()).get()).sendCode(email);
}

/** Step 2: the code from the email; resolves with the app's wallet handle. */
export async function loginWithEmailCode(code, { marketing }) {
  return signedIn(await (await (await mount()).get()).loginWithCode(code), marketing);
}

/**
 * Privy's signed identity token, sent to our indexer (one person: email + wallets, and the pending call link) and to
 * the mailing list. The email comes from that token, never from us. Best effort.
 */
async function afterLogin(wallet, marketing) {
  try {
    const { getIdentityToken } = await import("@privy-io/react-auth");
    const identityToken = await getIdentityToken();
    if (!identityToken) return;
    await sendPrivyIdentity(identityToken);
    if (!SIGNUP_URL) return;
    await fetch(SIGNUP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityToken, wallet, marketing, app: "solana" }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* the login itself already worked */ }
}

export const signedInWithEmail = () => { try { return localStorage.getItem(KIND_KEY) === "email"; } catch { return false; } };

/** On page load: the email user's wallet handle, without any prompt; null if they are not signed in any more. */
export async function restoreEmailWallet() {
  if (!PRIVY_APP_ID || !signedInWithEmail()) return null;
  const s = await (await mount()).get();
  if (!s.authenticated || !s.embedded) return null;
  const account = s.embedded.standardWallet.accounts.find((a) => a.address === s.embedded.address);
  return account ? session(s.embedded.standardWallet, account) : null;
}

export async function logoutEmail() {
  try { localStorage.removeItem(KIND_KEY); } catch { /* optional */ }
  if (!mounted) return;
  await (await (await mount()).get()).logout().catch(() => {});
}

