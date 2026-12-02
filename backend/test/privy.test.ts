import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import { createPrivyVerifier, privyIdentity } from "../src/shared/privy.js";

const APP = "cm-test-app";
const SOL = "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV";
const EVM = "0x52908400098527886E0F7030069857D2E4169EE7";

async function setup() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
  const sign = (claims: Record<string, unknown>, o: { aud?: string; iss?: string; exp?: string } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: "k1" }).setSubject("did:privy:abc123").setIssuer(o.iss ?? "privy.io").setAudience(o.aud ?? APP).setIssuedAt().setExpirationTime(o.exp ?? "1h").sign(privateKey);
  return { verify: createPrivyVerifier(APP, createLocalJWKSet({ keys: [jwk] })), sign };
}

const accounts = JSON.stringify([
  { type: "email", address: "Someone@Example.com" },
  { type: "wallet", address: SOL, chain_type: "solana", wallet_client_type: "privy" },
  { type: "wallet", address: EVM, chain_type: "ethereum", wallet_client_type: "metamask" },
  { type: "wallet", address: "x", chain_type: "bitcoin-segwit" },
  { type: "farcaster", fid: 1 },
]);

describe("privy identity tokens", () => {
  it("reads the person, their email and wallets", async () => {
    const { verify, sign } = await setup();
    expect(await verify(await sign({ linked_accounts: accounts }))).toEqual({
      privyId: "did:privy:abc123",
      email: "someone@example.com",
      wallets: [{ chain: "solana", address: SOL }, { chain: "evm", address: EVM }],
    });
  });

  it("refuses another app, another issuer, an expired token, another key and garbage", async () => {
    const { verify, sign } = await setup();
    await expect(verify(await sign({ linked_accounts: accounts }, { aud: "other-app" }))).rejects.toThrow();
    await expect(verify(await sign({ linked_accounts: accounts }, { iss: "evil.io" }))).rejects.toThrow();
    await expect(verify(await sign({ linked_accounts: accounts }, { exp: "-1m" }))).rejects.toThrow();
    const other = await setup();
    await expect(verify(await other.sign({ linked_accounts: accounts }))).rejects.toThrow();
    await expect(verify("a.b.c")).rejects.toThrow();
    await expect(verify(undefined)).rejects.toThrow();
  });

  it("a Google login gives its email; a bad email is dropped", () => {
    expect(privyIdentity({ sub: "did:privy:x1", linked_accounts: [{ type: "google_oauth", email: "a@b.co" }] }).email).toBe("a@b.co");
    expect(privyIdentity({ sub: "did:privy:x1", linked_accounts: [{ type: "email", address: "nope" }] }).email).toBeNull();
    expect(() => privyIdentity({ sub: "did:privy:x1" })).toThrow(/linked_accounts/);
  });
});
