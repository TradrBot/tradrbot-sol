/**
 * Identity against a real Postgres. Runs only with IDENTITY_TEST_DATABASE_URL (a throwaway database: the schema is
 * dropped and rebuilt), e.g. postgres://test@127.0.0.1:55432/identity_test.
 */
import { generateKeyPairSigner, getBase58Decoder, getUtf8Encoder, signBytes } from "@solana/kit";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { linkMessage, verifyEvmMessage, verifyMessage } from "../src/indexer/messages.js";

const url = process.env.IDENTITY_TEST_DATABASE_URL;

describe("link message signatures", () => {
  it("both wallets sign the same text, and only that text", async () => {
    const sol = await generateKeyPairSigner();
    const evm = privateKeyToAccount(generatePrivateKey());
    const text = linkMessage(sol.address, evm.address, 1_800_000_000, "devnet");
    const solSig = getBase58Decoder().decode(await signBytes(sol.keyPair.privateKey, getUtf8Encoder().encode(text)));
    const evmSig = await evm.signMessage({ message: text });
    expect(await verifyMessage(sol.address, text, solSig)).toBe(true);
    expect(await verifyEvmMessage(evm.address, text, evmSig)).toBe(true);
    expect(await verifyEvmMessage(evm.address, text.replace("devnet", "mainnet"), evmSig)).toBe(false);
    expect(await verifyEvmMessage(privateKeyToAccount(generatePrivateKey()).address, text, evmSig)).toBe(false);
    expect(await verifyEvmMessage(evm.address, text, "0x1234")).toBe(false);
  });
});

describe.skipIf(!url)("identity (Postgres)", async () => {
  process.env.DATABASE_URL = url;
  process.env.DATABASE_SCHEMA = "identity_test";
  const { openDb, migrate } = await import("../src/indexer/db.js");
  const id = await import("../src/indexer/identity.js");
  const db = openDb();
  const sol = async () => ({ chain: "solana" as const, address: (await generateKeyPairSigner()).address as string });
  const evm = () => ({ chain: "evm" as const, address: privateKeyToAccount(generatePrivateKey()).address as string });
  const sig = { proof: "signature" as const, message: "m", signature: "s" };
  const call = (code: string, active = true) => id.upsertCall(db, { code, name: code.toUpperCase(), shareBps: 2_000, payoutChain: null, payoutAddress: null, active, notes: "" }, "admin");
  const userOf = async (w: { chain: string; address: string }) => (await db.query(`SELECT user_id FROM user_wallet WHERE chain = $1 AND address = $2`, [w.chain, w.address])).rows[0]?.user_id;
  const codeOf = async (w: { chain: string; address: string }) => (await id.walletIdentity(db, w as never)).call?.code ?? null;

  beforeAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS identity_test CASCADE; DROP SCHEMA IF EXISTS identity_test_offchain CASCADE`);
    await migrate(db);
  });
  beforeEach(async () => {
    await db.query(`TRUNCATE attribution, user_wallet, app_user, call_partner, identity_log, trader CASCADE`);
    await call("alpha");
    await call("beta");
    await call("gone", false);
  });
  afterAll(() => db.end());

  it("a new wallet gets a user and its call, once", async () => {
    const w = await sol();
    expect((await id.attribute(db, w, "alpha", sig)).call).toBe("alpha");
    expect(await codeOf(w)).toBe("alpha");
    await expect(id.attribute(db, w, "beta", sig)).rejects.toMatchObject({ code: "ALREADY_ATTRIBUTED" });
    await expect(id.attribute(db, await sol(), "nope", sig)).rejects.toMatchObject({ code: "UNKNOWN_CALL" });
    await expect(id.attribute(db, await sol(), "gone", sig)).rejects.toMatchObject({ code: "CALL_INACTIVE" });
  });

  it("refuses wallets that already traded, and Robinhood users", async () => {
    const trader = await sol();
    await db.query(`INSERT INTO trader (address, trades, first_seen, last_active) VALUES ($1, 3, 0, 0)`, [trader.address]);
    await expect(id.attribute(db, trader, "alpha", sig)).rejects.toMatchObject({ code: "ALREADY_TRADING" });
    const s = await sol();
    await id.linkWallets(db, s, evm(), sig);
    await expect(id.attribute(db, s, "alpha", sig)).rejects.toMatchObject({ code: "HAS_EVM_WALLET" });
  });

  it("linking a new EVM wallet keeps the person and their call", async () => {
    const s = await sol();
    const e = evm();
    await id.attribute(db, s, "alpha", sig);
    const user = await id.linkWallets(db, s, e, sig);
    expect([await userOf(s), await userOf(e)]).toEqual([user, user]);
    expect(await codeOf(e)).toBe("alpha");
    expect((await id.walletIdentity(db, s)).chains.sort()).toEqual(["evm", "solana"]);
    expect(await id.linkWallets(db, e, s, sig)).toBe(user); // idempotent
  });

  it("a Robinhood user moving to Solana stays with the call that brought them first", async () => {
    const e = evm();
    const s = await sol();
    // Imported from Robinhood with the original date, then a Solana sign-up through another call's link.
    expect((await id.importAttributions(db, [{ wallet: e, code: "alpha", at: new Date("2026-11-20T00:00:00Z") }], "admin"))[0]!.result).toBe("imported");
    await id.attribute(db, s, "beta", sig);
    const user = await id.linkWallets(db, s, e, sig);
    expect([await codeOf(s), await codeOf(e), await userOf(s)]).toEqual(["alpha", "alpha", user]);
    const { rows } = await db.query(`SELECT details FROM identity_log WHERE kind = 'merged'`);
    expect(rows[0].details.losingAttribution.call).toBe("beta");
    expect((await db.query(`SELECT count(*)::int AS n FROM app_user`)).rows[0].n).toBe(1);
  });

  it("import never overwrites, and stats count people across chains", async () => {
    const e = evm();
    const s = await sol();
    await id.importAttributions(db, [{ wallet: e, code: "alpha" }], "admin");
    const again = await id.importAttributions(db, [{ wallet: e, code: "beta" }, { wallet: await sol(), code: "nope" }], "admin");
    expect(again.map((r) => r.result)).toEqual(["already_attributed", "unknown_call"]);
    await id.linkWallets(db, e, s, sig);
    await db.query(`INSERT INTO trader (address, trades, volume, fees_paid, first_seen, last_active) VALUES ($1, 2, 5000000000, 40000000, 0, 0)`, [s.address]);
    const alpha = (await id.callStats(db)).find((c) => c.code === "alpha")!;
    expect(alpha).toMatchObject({ users: 1, imported: 1, wallets: { solana: 1, evm: 1 }, trades: 2, volume: "5000000000", fees: "40000000" });
    const users = await id.callUsers(db, "alpha");
    expect(users[0]!.wallets.map((w: { chain: string }) => w.chain).sort()).toEqual(["evm", "solana"]);
  });

  it("two links racing for the same pair end with one user", async () => {
    const s = await sol();
    const e = evm();
    // The loser of the race hits the unique key, retries, and finds the winner's user.
    const users = await Promise.all([id.linkWallets(db, s, e, sig), id.linkWallets(db, e, s, sig), id.linkWallets(db, s, e, sig)]);
    expect(new Set(users).size).toBe(1);
    expect(await userOf(s)).toBe(await userOf(e));
    // Two sign-ups of one new wallet: one wins, the other is told it is already attributed (never a 500).
    const w = await sol();
    const r = await Promise.allSettled([id.attribute(db, w, "alpha", sig), id.attribute(db, w, "beta", sig)]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBe(1);
    expect(r.find((x) => x.status === "rejected")).toMatchObject({ reason: { code: "ALREADY_ATTRIBUTED" } });
  });

  it("a Privy login joins its email and wallets to the person they already were", async () => {
    const phantom = await sol();
    const embedded = await sol();
    await id.attribute(db, phantom, "alpha", sig);
    const user = await id.linkPrivy(db, { privyId: "did:privy:p1", email: "a@b.co", wallets: [phantom, embedded] });
    expect([await userOf(phantom), await userOf(embedded)]).toEqual([user, user]);
    expect(await codeOf(embedded)).toBe("alpha");
    expect((await db.query(`SELECT privy_id, email FROM app_user WHERE id = $1`, [user])).rows[0]).toEqual({ privy_id: "did:privy:p1", email: "a@b.co" });
    // Next login: same user, and a wallet added later in Privy joins too.
    const later = evm();
    expect(await id.linkPrivy(db, { privyId: "did:privy:p1", email: "a@b.co", wallets: [embedded, later] })).toBe(user);
    expect(await userOf(later)).toBe(user);
    expect((await db.query(`SELECT count(*)::int AS n FROM app_user`)).rows[0].n).toBe(1);
  });

  it("POST /api/identity/privy: verified token in, person and call out", async () => {
    const { Hono } = await import("hono");
    const { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } = await import("jose");
    const { identityRoutes } = await import("../src/indexer/api/identity.js");
    const { createAdminAuth } = await import("../src/indexer/api/admin.js");
    const { createPrivyVerifier } = await import("../src/shared/privy.js");
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "ES256" };
    const app = new Hono();
    identityRoutes(app as never, { db, auth: createAdminAuth(), privy: createPrivyVerifier("app", createLocalJWKSet({ keys: [jwk] })) });
    const s = await sol();
    const token = await new SignJWT({ linked_accounts: JSON.stringify([{ type: "email", address: "x@y.io" }, { type: "wallet", address: s.address, chain_type: "solana" }]) })
      .setProtectedHeader({ alg: "ES256", kid: "k" }).setSubject("did:privy:route1").setIssuer("privy.io").setAudience("app").setExpirationTime("1h").sign(privateKey);
    const post = (b: unknown) => app.request("/api/identity/privy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }, { incoming: { headers: {}, socket: { remoteAddress: "10.0.0.1" } } });
    const ok = await post({ identityToken: token, call: "beta" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ known: true, call: { code: "beta" }, callResult: "attributed" });
    const again = await post({ identityToken: token, call: "alpha" });
    expect(await again.json()).toMatchObject({ call: { code: "beta" }, callResult: "ALREADY_ATTRIBUTED" });
    expect((await post({ identityToken: token + "x" })).status).toBe(401);
  });
});
