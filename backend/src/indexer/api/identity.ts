/**
 * Identity and calls (identity.ts; the database is shared with the Robinhood apps):
 *   GET  /api/calls/:code                       { code, name } of an active call (the app shows "you came from …")
 *   POST /api/identity/attribute                { wallet, call, issuedAt, signature }: the Solana wallet's `signMessage`
 *                                               of `callMessage`. First touch, once per person, before any trade.
 *   POST /api/identity/link                     { solana, evm, issuedAt, solanaSignature, evmSignature }: both wallets
 *                                               sign the same `linkMessage` (Solana signMessage, EVM personal_sign).
 *   POST /api/identity/privy                    { identityToken, call? }: a Privy login. The token's verified email and
 *                                               wallets become one person; `call` attributes it (no signature: the
 *                                               token proves the wallets). 503 without PRIVY_APP_ID.
 *   GET  /api/identity/:chain/:address          { known, call, chains } — never another wallet's address
 * Admin (Authorization: Bearer <token from /api/admin/session>):
 *   GET  /api/admin/calls                       every call: people, wallets per chain, and Solana trades, volume, fees
 *   PUT  /api/admin/calls/:code                 { name, shareBps, payoutChain?, payoutAddress?, active?, notes? }
 *   GET  /api/admin/calls/:code/people          the call's people with all their wallets
 *   POST /api/admin/calls/import                { rows: [{ chain, address, call, at? }] } (≤ 1000)
 */
import { cluster } from "../../shared/config.js";
import { RateLimiter } from "../../shared/http.js";
import { createPrivyVerifier } from "../../shared/privy.js";
import { ipOf, type App, type AppContext } from "../app.js";
import { big, type Db } from "../db.js";
import {
  attribute, CALL_CODE_RE, callPeople, callStats, getCall, IdentityError, importAttributions, linkMessage, linkPrivy, linkWallets,
  normalizeWallet, upsertCall, verifyEvmMessage, verifySolanaMessage, walletIdentity, type Chain, type IdentityDb,
} from "../identity.js";
import { callMessage, freshIssuedAt } from "../messages.js";
import type { AdminAuth } from "./admin.js";

const APP = "solana";
const STATUS: Record<string, 400 | 401 | 404 | 409 | 410 | 429 | 503> = {
  INVALID_REQUEST: 400, INVALID_WALLET: 400, INVALID_SIGNATURE: 401, UNAUTHORIZED: 401, UNKNOWN_CALL: 404, CALL_INACTIVE: 410,
  CHALLENGE_EXPIRED: 410, ALREADY_ATTRIBUTED: 409, ALREADY_TRADING: 409, OTHER_APP: 409, RATE_LIMITED: 429, UNAVAILABLE: 503,
};
const fail = (c: AppContext, code: string, message: string) => c.json({ code, message }, STATUS[code] ?? 400);
const body = async (c: AppContext) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

export function identityRoutes(app: App, o: { db: Db; identity: IdentityDb; auth: AdminAuth; privy?: ReturnType<typeof createPrivyVerifier> }) {
  const privy = o.privy ?? (process.env.PRIVY_APP_ID ? createPrivyVerifier(process.env.PRIVY_APP_ID) : undefined);
  const id = o.identity;
  const ipLimit = new RateLimiter(10, 0.2);
  const readLimit = new RateLimiter(60, 2);
  // This app's own data: Solana trades of these wallets.
  const hasTraded = async (wallets: string[]) => !!(await o.db.query(`SELECT 1 FROM trader WHERE address = ANY($1) AND trades > 0 LIMIT 1`, [wallets])).rows[0];
  const activity = async (wallets: string[]) => {
    const r = (await o.db.query(`SELECT COALESCE(SUM(trades), 0) AS trades, COALESCE(SUM(volume), 0) AS volume, COALESCE(SUM(fees_paid), 0) AS fees FROM trader WHERE address = ANY($1)`, [wallets])).rows[0];
    return { trades: Number(r?.trades ?? 0), volume: big(r?.volume), fees: big(r?.fees) };
  };
  const caught = (c: AppContext, e: unknown) => {
    if (e instanceof IdentityError) return fail(c, e.code, e.message);
    throw e;
  };

  app.get("/api/calls/:code", async (c) => {
    if (!readLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many requests.");
    const code = c.req.param("code").toLowerCase();
    const call = CALL_CODE_RE.test(code) ? await getCall(id, code) : undefined;
    if (!call) return fail(c, "UNKNOWN_CALL", "This link is not valid.");
    if (!call.active) return fail(c, "CALL_INACTIVE", "This link is no longer active.");
    return c.json({ code: call.code, name: call.name });
  });

  app.post("/api/identity/attribute", async (c) => {
    if (!ipLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.");
    const b = await body(c);
    try {
      const w = normalizeWallet("solana", b.wallet);
      const code = String(b.call ?? "").trim().toLowerCase();
      if (!CALL_CODE_RE.test(code)) return fail(c, "UNKNOWN_CALL", "This link is not valid.");
      if (!freshIssuedAt(b.issuedAt)) return fail(c, "CHALLENGE_EXPIRED", "This signature has expired. Please sign again.");
      const message = callMessage(w.address, code, b.issuedAt, cluster());
      if (!verifySolanaMessage(w.address, message, b.signature)) return fail(c, "INVALID_SIGNATURE", "The signature does not belong to this wallet.");
      return c.json(await attribute(id, w, code, { proof: "signature", message, signature: String(b.signature) }, { app: APP, hasTraded }));
    } catch (e) {
      return caught(c, e);
    }
  });

  app.post("/api/identity/link", async (c) => {
    if (!ipLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.");
    const b = await body(c);
    try {
      const sol = normalizeWallet("solana", b.solana);
      const evm = normalizeWallet("evm", b.evm);
      if (!freshIssuedAt(b.issuedAt)) return fail(c, "CHALLENGE_EXPIRED", "This signature has expired. Please sign again.");
      // The checksummed EVM address is in the text: the app must build it the same way (viem getAddress).
      const message = linkMessage(sol.address, evm.address, b.issuedAt);
      const okSol = verifySolanaMessage(sol.address, message, b.solanaSignature);
      const okEvm = await verifyEvmMessage(evm.address, message, b.evmSignature);
      if (!okSol || !okEvm) return fail(c, "INVALID_SIGNATURE", `The ${!okSol ? "Solana" : "EVM"} signature does not belong to that wallet.`);
      await linkWallets(id, sol, evm, { proof: "signature", message, signature: JSON.stringify({ solana: b.solanaSignature, evm: b.evmSignature }) });
      return c.json(await walletIdentity(id, sol));
    } catch (e) {
      return caught(c, e);
    }
  });

  app.post("/api/identity/privy", async (c) => {
    if (!ipLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.");
    if (!privy) return fail(c, "UNAVAILABLE", "Email sign-in is not set up.");
    const b = await body(c);
    let who;
    try {
      who = await privy(b.identityToken);
    } catch {
      return fail(c, "INVALID_SIGNATURE", "Your sign-in expired. Please sign in again.");
    }
    try {
      const wallets = who.wallets.flatMap((w) => {
        try {
          return [normalizeWallet(w.chain, w.address)];
        } catch {
          return [];
        }
      });
      await linkPrivy(id, { privyId: who.privyId, email: who.email, wallets });
      const solana = wallets.find((w) => w.chain === "solana");
      const code = String(b.call ?? "").trim().toLowerCase();
      let callResult: string | null = null;
      if (solana && CALL_CODE_RE.test(code)) {
        // Best effort: someone who already has a call, already traded or uses another app keeps what they have.
        callResult = await attribute(id, solana, code, { proof: "privy", message: who.privyId }, { app: APP, hasTraded }).then(
          () => "attributed",
          (e) => (e instanceof IdentityError ? e.code : Promise.reject(e)),
        );
      }
      return c.json({ ...(solana ? await walletIdentity(id, solana) : { known: true, call: null, chains: [] }), callResult });
    } catch (e) {
      return caught(c, e);
    }
  });

  app.get("/api/identity/:chain/:address", async (c) => {
    if (!readLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many requests.");
    try {
      return c.json(await walletIdentity(id, normalizeWallet(c.req.param("chain"), c.req.param("address"))));
    } catch (e) {
      return caught(c, e);
    }
  });

  // ---------------------------------------------------------------- admin

  const admin = (c: AppContext) => o.auth.who(c.req.header("authorization"));

  app.get("/api/admin/calls", async (c) => {
    if (!admin(c)) return fail(c, "UNAUTHORIZED", "Sign in again.");
    return c.json({ calls: await callStats(id, { chain: "solana", activity }) });
  });

  app.put("/api/admin/calls/:code", async (c) => {
    const who = admin(c);
    if (!who) return fail(c, "UNAUTHORIZED", "Sign in again.");
    const code = c.req.param("code").toLowerCase();
    const b = await body(c);
    const name = String(b.name ?? "").trim();
    const shareBps = Number(b.shareBps);
    if (!CALL_CODE_RE.test(code)) return fail(c, "INVALID_REQUEST", "Code: 2-32 lowercase letters, numbers, - or _.");
    if (!name || name.length > 80) return fail(c, "INVALID_REQUEST", "Name: 1-80 characters.");
    if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > 10_000) return fail(c, "INVALID_REQUEST", "shareBps: 0-10000.");
    let payout: { chain: Chain; address: string } | null = null;
    try {
      if (b.payoutAddress) payout = normalizeWallet(b.payoutChain, b.payoutAddress);
    } catch (e) {
      return caught(c, e);
    }
    await upsertCall(id, { code, name, shareBps, payoutChain: payout?.chain ?? null, payoutAddress: payout?.address ?? null, active: b.active !== false, notes: String(b.notes ?? "").slice(0, 2_000) }, who);
    return c.json(await getCall(id, code));
  });

  app.get("/api/admin/calls/:code/people", async (c) => {
    if (!admin(c)) return fail(c, "UNAUTHORIZED", "Sign in again.");
    return c.json({ people: await callPeople(id, c.req.param("code").toLowerCase()) });
  });

  app.post("/api/admin/calls/import", async (c) => {
    const who = admin(c);
    if (!who) return fail(c, "UNAUTHORIZED", "Sign in again.");
    const b = await body(c);
    if (!Array.isArray(b.rows) || b.rows.length === 0 || b.rows.length > 1_000) return fail(c, "INVALID_REQUEST", "rows: 1-1000 entries.");
    try {
      const rows = (b.rows as Record<string, unknown>[]).map((r) => {
        const at = r.at === undefined ? undefined : new Date(String(r.at));
        if (at && Number.isNaN(at.getTime())) throw new IdentityError("INVALID_WALLET", `Invalid date: ${String(r.at)}`);
        return { wallet: normalizeWallet(r.chain, r.address), code: String(r.call ?? "").trim().toLowerCase(), at };
      });
      const results = await importAttributions(id, rows, { admin: who, app: APP });
      return c.json({ results: results.map((r) => ({ chain: r.wallet.chain, address: r.wallet.address, call: r.code, result: r.result })) });
    } catch (e) {
      return caught(c, e);
    }
  });
}
