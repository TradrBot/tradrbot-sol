/**
 * Identity (identity.ts, shared with the Robinhood indexer). Signature checks always run; the database tests run only
 * with IDENTITY_TEST_DATABASE_URL (a throwaway Postgres: the `identity` schema is dropped and rebuilt).
 */
import { generateKeyPairSigner, getBase58Decoder, getUtf8Encoder, signBytes } from "@solana/kit";
import pg from "pg";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as id from "../src/indexer/identity.js";

const url = process.env.IDENTITY_TEST_DATABASE_URL;

describe("signatures (no chain SDK)", () => {
  it("Solana and EVM wallets sign the same link text, and only that text", async () => {
    const sol = await generateKeyPairSigner();
    const evm = privateKeyToAccount(generatePrivateKey());
    const text = id.linkMessage(sol.address, evm.address, 1_800_000_000);
    const solSig = getBase58Decoder().decode(await signBytes(sol.keyPair.privateKey, getUtf8Encoder().encode(text)));
    expect(id.verifySolanaMessage(sol.address, text, solSig)).toBe(true);
    expect(id.verifySolanaMessage(sol.address, text + " ", solSig)).toBe(false);
    expect(id.verifySolanaMessage((await generateKeyPairSigner()).address, text, solSig)).toBe(false);
    expect(id.verifySolanaMessage(sol.address, text, "notbase58!")).toBe(false);
    const evmSig = await evm.signMessage({ message: text });
    expect(await id.verifyEvmMessage(evm.address, text, evmSig)).toBe(true);
    expect(await id.verifyEvmMessage(privateKeyToAccount(generatePrivateKey()).address, text, evmSig)).toBe(false);
    expect(await id.verifyEvmMessage(evm.address, text, "0x1234")).toBe(false);
  });

  it("normalizes wallets and refuses junk", async () => {
    const s = (await generateKeyPairSigner()).address;
    expect(id.normalizeWallet("solana", s)).toEqual({ chain: "solana", address: s });
    expect(id.normalizeWallet("evm", "0x52908400098527886e0f7030069857d2e4169ee7").address).toBe("0x52908400098527886E0F7030069857D2E4169EE7");
    for (const [c, a] of [["solana", "0x52908400098527886e0f7030069857d2e4169ee7"], ["evm", s], ["btc", s], ["solana", "111"]]) {
      expect(() => id.normalizeWallet(c, a)).toThrow(id.IdentityError);
    }
  });
});

describe.skipIf(!url)("identity (Postgres)", () => {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const db = id.pgIdentityDb(pool as never);
  const traded = new Set<string>();
  const app = { app: "solana", hasTraded: async (ws: string[]) => ws.some((w) => traded.has(w)) };
  const sol = async () => ({ chain: "solana" as const, address: (await generateKeyPairSigner()).address as string });
  const evm = () => ({ chain: "evm" as const, address: privateKeyToAccount(generatePrivateKey()).address as string });
  const sig = { proof: "signature" as const, message: "m", signature: "s" };
  const call = (code: string, active = true) => id.upsertCall(db, { code, name: code.toUpperCase(), shareBps: 2_000, payoutChain: null, payoutAddress: null, active, notes: "" }, "admin");
  const personOf = async (w: id.WalletRef) => (await pool.query(`SELECT person_id FROM identity.wallet WHERE chain = $1 AND address = $2`, [w.chain, w.address])).rows[0]?.person_id;
  const codeOf = async (w: id.WalletRef) => (await id.walletIdentity(db, w)).call?.code ?? null;
  const people = async () => (await pool.query(`SELECT count(*)::int AS n FROM identity.person`)).rows[0].n;

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS identity CASCADE`);
    await id.migrateIdentity(pool);
    await id.migrateIdentity(pool); // twice: idempotent
  });
  beforeEach(async () => {
    traded.clear();
    await pool.query(`TRUNCATE identity.attribution, identity.wallet, identity.person, identity.call, identity.log CASCADE`);
    await call("alpha");
    await call("beta");
    await call("gone", false);
  });
  afterAll(() => pool.end());

  it("a new wallet gets a person and its call, once", async () => {
    const w = await sol();
    expect((await id.attribute(db, w, "alpha", sig, app)).call).toBe("alpha");
    expect(await codeOf(w)).toBe("alpha");
    await expect(id.attribute(db, w, "beta", sig, app)).rejects.toMatchObject({ code: "ALREADY_ATTRIBUTED" });
    await expect(id.attribute(db, await sol(), "nope", sig, app)).rejects.toMatchObject({ code: "UNKNOWN_CALL" });
    await expect(id.attribute(db, await sol(), "gone", sig, app)).rejects.toMatchObject({ code: "CALL_INACTIVE" });
  });

  it("refuses people who already traded here or use another app", async () => {
    const t = await sol();
    traded.add(t.address);
    await expect(id.attribute(db, t, "alpha", sig, app)).rejects.toMatchObject({ code: "ALREADY_TRADING" });
    const s = await sol();
    await id.linkWallets(db, s, evm(), sig);
    await expect(id.attribute(db, s, "alpha", sig, app)).rejects.toMatchObject({ code: "OTHER_APP" });
  });

  it("linking a new EVM wallet keeps the person and their call", async () => {
    const s = await sol();
    const e = evm();
    await id.attribute(db, s, "alpha", sig, app);
    const person = await id.linkWallets(db, s, e, sig);
    expect([await personOf(s), await personOf(e)]).toEqual([person, person]);
    expect(await codeOf(e)).toBe("alpha");
    expect((await id.walletIdentity(db, s)).chains.sort()).toEqual(["evm", "solana"]);
    expect(await id.linkWallets(db, e, s, sig)).toBe(person);
  });

  it("someone moving apps stays with the call that brought them first", async () => {
    const e = evm();
    const s = await sol();
    // Came to Robinhood through alpha (imported with the original date), then signed up on Solana through beta.
    expect((await id.importAttributions(db, [{ wallet: e, code: "alpha", at: new Date("2026-11-20T00:00:00Z") }], { admin: "a", app: "robinhood" }))[0]!.result).toBe("imported");
    await id.attribute(db, s, "beta", sig, app);
    const person = await id.linkWallets(db, s, e, sig);
    expect([await codeOf(s), await codeOf(e), await personOf(s)]).toEqual(["alpha", "alpha", person]);
    const { rows } = await pool.query(`SELECT details FROM identity.log WHERE kind = 'merged'`);
    expect(rows[0].details.losingAttribution).toMatchObject({ call: "beta", app: "solana" });
    expect(await people()).toBe(1);
  });

  it("import never overwrites; stats count people across chains with this app's activity", async () => {
    const e = evm();
    const s = await sol();
    await id.importAttributions(db, [{ wallet: e, code: "alpha" }], { admin: "a", app: "robinhood" });
    const again = await id.importAttributions(db, [{ wallet: e, code: "beta" }, { wallet: await sol(), code: "nope" }], { admin: "a", app: "robinhood" });
    expect(again.map((r) => r.result)).toEqual(["already_attributed", "unknown_call"]);
    await id.linkWallets(db, e, s, sig);
    const seen: string[][] = [];
    const stats = await id.callStats(db, { chain: "solana", activity: async (ws) => (seen.push(ws), { trades: 2, volume: 5_000_000_000n, fees: 40_000_000n }) });
    expect(stats.find((c) => c.code === "alpha")).toMatchObject({ people: 1, imported: 1, wallets: { solana: 1, evm: 1 }, solana: { trades: 2, volume: "5000000000", fees: "40000000" } });
    expect(stats.find((c) => c.code === "beta")).toMatchObject({ people: 0, solana: { trades: 0 } });
    expect(seen).toEqual([[s.address]]);
    expect((await id.callPeople(db, "alpha"))[0]!.wallets.map((w: { chain: string }) => w.chain).sort()).toEqual(["evm", "solana"]);
  });

  it("a Privy login joins its email and wallets to the person they already were", async () => {
    const phantom = await sol();
    const embedded = await sol();
    await id.attribute(db, phantom, "alpha", sig, app);
    const person = await id.linkPrivy(db, { privyId: "did:privy:p1", email: "a@b.co", wallets: [phantom, embedded] });
    expect([await personOf(phantom), await personOf(embedded), await codeOf(embedded)]).toEqual([person, person, "alpha"]);
    expect((await pool.query(`SELECT privy_id, email FROM identity.person WHERE id = $1`, [person])).rows[0]).toEqual({ privy_id: "did:privy:p1", email: "a@b.co" });
    const later = evm();
    expect(await id.linkPrivy(db, { privyId: "did:privy:p1", email: "a@b.co", wallets: [embedded, later] })).toBe(person);
    expect(await personOf(later)).toBe(person);
    expect(await id.linkPrivy(db, { privyId: "did:privy:p2", email: null, wallets: [] })).toBeTruthy(); // X login: a person with no wallet yet
    expect(await people()).toBe(2);
  });

  it("racing requests end with one person, never a 500", async () => {
    const s = await sol();
    const e = evm();
    const ids = await Promise.all([id.linkWallets(db, s, e, sig), id.linkWallets(db, e, s, sig), id.linkWallets(db, s, e, sig)]);
    expect(new Set(ids).size).toBe(1);
    const w = await sol();
    const r = await Promise.allSettled([id.attribute(db, w, "alpha", sig, app), id.attribute(db, w, "beta", sig, app)]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBe(1);
    expect(r.find((x) => x.status === "rejected")).toMatchObject({ reason: { code: "ALREADY_ATTRIBUTED" } });
  });

  it("POST /api/identity/privy: verified token in, person and call out", async () => {
    const { Hono } = await import("hono");
    const { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } = await import("jose");
    const { identityRoutes } = await import("../src/indexer/api/identity.js");
    const { createAdminAuth } = await import("../src/indexer/api/admin.js");
    const { createPrivyVerifier } = await import("../src/shared/privy.js");
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "ES256" };
    const web = new Hono();
    const chainDb = { query: async () => ({ rows: [] }) }; // no Solana trades
    identityRoutes(web as never, { db: chainDb as never, identity: db, auth: createAdminAuth(), privy: createPrivyVerifier("app", createLocalJWKSet({ keys: [jwk] })) });
    const s = await sol();
    const token = await new SignJWT({ linked_accounts: JSON.stringify([{ type: "email", address: "x@y.io" }, { type: "wallet", address: s.address, chain_type: "solana" }]) })
      .setProtectedHeader({ alg: "ES256", kid: "k" }).setSubject("did:privy:route1").setIssuer("privy.io").setAudience("app").setExpirationTime("1h").sign(privateKey);
    const post = (b: unknown) => web.request("/api/identity/privy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }, { incoming: { headers: {}, socket: { remoteAddress: "10.0.0.1" } } });
    const ok = await post({ identityToken: token, call: "beta" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ known: true, call: { code: "beta" }, callResult: "attributed" });
    expect(await (await post({ identityToken: token, call: "alpha" })).json()).toMatchObject({ call: { code: "beta" }, callResult: "ALREADY_ATTRIBUTED" });
    expect((await post({ identityToken: token + "x" })).status).toBe(401);
  });
});
