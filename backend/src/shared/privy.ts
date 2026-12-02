/**
 * Privy identity tokens (the app's `getIdentityToken()`): an ES256 JWT signed by Privy for this app, whose
 * `linked_accounts` claim lists the person's verified email / Google account and wallets. It is the proof for the
 * identity tables that these wallets and this email belong to one person, with no signature prompt.
 * Needs "identity tokens" turned on in the Privy dashboard.
 */
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export type PrivyWallet = { chain: "solana" | "evm"; address: string };
export type PrivyIdentity = { privyId: string; email: string | null; wallets: PrivyWallet[] };

const MAX_TOKEN = 16_384;

/** The person in a verified token's payload. Unknown account types and chains are ignored. */
export function privyIdentity(payload: JWTPayload): PrivyIdentity {
  const privyId = typeof payload.sub === "string" && /^did:privy:[A-Za-z0-9]+$/.test(payload.sub) ? payload.sub : null;
  if (!privyId) throw new Error("identity token without a Privy user id");
  let accounts: unknown = payload.linked_accounts;
  if (typeof accounts === "string") accounts = JSON.parse(accounts);
  if (!Array.isArray(accounts)) throw new Error("identity token without linked_accounts (turn identity tokens on in Privy)");
  let email: string | null = null;
  const wallets: PrivyWallet[] = [];
  for (const a of accounts as Record<string, unknown>[]) {
    if (a?.type === "email" && typeof a.address === "string") email ??= a.address.trim().toLowerCase();
    else if (a?.type === "google_oauth" && typeof a.email === "string") email ??= a.email.trim().toLowerCase();
    else if (a?.type === "wallet" && typeof a.address === "string") {
      if (a.chain_type === "solana") wallets.push({ chain: "solana", address: a.address });
      else if (a.chain_type === "ethereum") wallets.push({ chain: "evm", address: a.address });
    }
  }
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) email = null;
  return { privyId, email, wallets };
}

/** Verifies a token against Privy's keys for `appId` (fetched and cached by jose). `keys` is for tests. */
export function createPrivyVerifier(appId: string, keys?: JWTVerifyGetKey) {
  const jwks = keys ?? createRemoteJWKSet(new URL(`https://auth.privy.io/api/v1/apps/${encodeURIComponent(appId)}/jwks.json`));
  return async (token: unknown): Promise<PrivyIdentity> => {
    if (typeof token !== "string" || token.length > MAX_TOKEN) throw new Error("missing identity token");
    const { payload } = await jwtVerify(token, jwks, { issuer: "privy.io", audience: appId, algorithms: ["ES256"] });
    return privyIdentity(payload);
  };
}
