// Email / Google login (Privy): the user gets a Solana wallet of their own (non-custodial, exportable) without
// installing anything. Privy's wallet is a Wallet Standard wallet, so it goes through the same `session()` as
// Phantom: the relayer pays the fees, the wallet only signs. Loaded on the first "Email or Google". Off without
// VITE_PRIVY_APP_ID.
import { RPC_URL } from "./backend.js";
import { sendPrivyIdentity } from "./calls.js";
import { session, WALLET_CHAIN } from "./wallets.js";

export const PRIVY_APP_ID = import.meta.env?.VITE_PRIVY_APP_ID ?? "";
// The mailing list is the Robinhood app's API, shared by both apps. Not set: nothing is saved.
const SIGNUP_URL = import.meta.env?.VITE_SIGNUP_URL ?? "";
const KIND_KEY = "tb.wallet.kind";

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
      const embedded = wallets.find((w) => w.standardWallet.isPrivyWallet);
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
          login: () => new Promise((resolve, reject) => {
            pending.current = { resolve, reject };
            if (authenticated && embedded) {
              pending.current = null;
              const s = handle(embedded);
              if (s) resolve(s);
              else reject(new Error("Your wallet is not ready yet. Try again."));
            } else login({ loginMethods: ["email", "google"] });
          }),
          logout,
        };
        onReady();
      });
      return null;
    }

    const ws = RPC_URL.replace(/^http/, "ws");
    const host = document.createElement("div");
    host.id = "tb-privy";
    document.body.appendChild(host);
    createRoot(host, { onUncaughtError: (e) => console.error("[privy]", e?.message ?? e) }).render(
      h(privy.PrivyProvider, {
        appId: PRIVY_APP_ID,
        config: {
          loginMethods: ["email", "google"],
          appearance: { theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light", accentColor: "#5b82c4", logo: `${window.location.origin}/brand/tradrbot-128.png`, landingHeader: "Sign in to TradrBot", walletChainType: "solana-only" },
          embeddedWallets: { ethereum: { createOnLogin: "off" }, solana: { createOnLogin: "all-users" } },
          solana: { rpcs: { [WALLET_CHAIN]: { rpc: kit.createSolanaRpc(RPC_URL), rpcSubscriptions: kit.createSolanaRpcSubscriptions(ws) } } },
        },
      }, h(Bridge)),
    );
    // Privy that never comes up (bad app id, blocked script): fail instead of spinning, and try afresh next time.
    const up = Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error("Email sign-in is unavailable right now. Use a wallet or try again later.")), 15_000))]);
    up.catch(() => { mounted = null; });
    return { get: () => up.then(() => current) };
  })());
}

/** Opens Privy (email or Google), then resolves with the app's wallet handle (like `connectWallet`). Code 4001 if closed. */
export async function loginWithEmail({ marketing }) {
  const s = await (await (await mount()).get()).login();
  try { localStorage.setItem(KIND_KEY, "email"); } catch { /* optional */ }
  void afterLogin(s.user, marketing);
  return s;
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

