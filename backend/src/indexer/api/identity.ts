/**
 * Identity and calls (identity.ts):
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
 *   GET  /api/admin/calls                       every call with people, wallets, Solana trades, volume and fees
 *   PUT  /api/admin/calls/:code                 { name, shareBps, payoutChain?, payoutAddress?, active?, notes? }
 *   GET  /api/admin/calls/:code/users           the call's people with all their wallets
 *   POST /api/admin/calls/import                { rows: [{ chain, address, call, at? }] } (≤ 1000): Robinhood attributions
 */
import { cluster } from "../../shared/config.js";
import { createPrivyVerifier } from "../../shared/privy.js";
import { RateLimiter } from "../../shared/http.js";
import { ipOf, type App, type AppContext } from "../app.js";
import type { Db } from "../db.js";
import { attribute, linkPrivy, CALL_CODE_RE, callStats, callUsers, getCall, IdentityError, importAttributions, linkWallets, normalizeWallet, upsertCall, walletIdentity, type Chain } from "../identity.js";
import { callMessage, freshIssuedAt, linkMessage, verifyEvmMessage, verifyMessage } from "../messages.js";
import type { AdminAuth } from "./admin.js";

const STATUS: Record<string, 400 | 401 | 403 | 404 | 409 | 410 | 429> = {
  INVALID_REQUEST: 400, INVALID_WALLET: 400, INVALID_SIGNATURE: 401, UNAUTHORIZED: 401, UNKNOWN_CALL: 404, CALL_INACTIVE: 410,
  CHALLENGE_EXPIRED: 410, ALREADY_ATTRIBUTED: 409, ALREADY_TRADING: 409, HAS_EVM_WALLET: 409, RATE_LIMITED: 429,
};
const UNAVAILABLE = 503;
const fail = (c: AppContext, code: string, message: string) => c.json({ code, message }, STATUS[code] ?? 400);
const body = async (c: AppContext) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

export function identityRoutes(app: App, o: { db: Db; auth: AdminAuth; privy?: ReturnType<typeof createPrivyVerifier> }) {
  const privy = o.privy ?? (process.env.PRIVY_APP_ID ? createPrivyVerifier(process.env.PRIVY_APP_ID) : undefined);
  const ipLimit = new RateLimiter(10, 0.2);
  const readLimit = new RateLimiter(60, 2);
  const caught = (c: AppContext, e: unknown) => {
    if (e instanceof IdentityError) return fail(c, e.code, e.message);
    throw e;
  };

  app.get("/api/calls/:code", async (c) => {
    if (!readLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many requests.");
    const code = c.req.param("code").toLowerCase();
    const call = CALL_CODE_RE.test(code) ? await getCall(o.db, code) : undefined;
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
      if (!(await verifyMessage(w.address, message, b.signature))) return fail(c, "INVALID_SIGNATURE", "The signature does not belong to this wallet.");
      return c.json(await attribute(o.db, w, code, { proof: "signature", message, signature: String(b.signature) }));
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
      const message = linkMessage(sol.address, evm.address, b.issuedAt, cluster());
      const [okSol, okEvm] = await Promise.all([verifyMessage(sol.address, message, b.solanaSignature), verifyEvmMessage(evm.address, message, b.evmSignature)]);
      if (!okSol || !okEvm) return fail(c, "INVALID_SIGNATURE", `The ${!okSol ? "Solana" : "EVM"} signature does not belong to that wallet.`);
      const signature = JSON.stringify({ solana: b.solanaSignature, evm: b.evmSignature });
      await linkWallets(o.db, sol, evm, { proof: "signature", message, signature });
      return c.json(await walletIdentity(o.db, sol));
    } catch (e) {
      return caught(c, e);
    }
  });

  app.post("/api/identity/privy", async (c) => {
    if (!ipLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.");
    if (!privy) return c.json({ code: "UNAVAILABLE", message: "Email sign-in is not set up." }, UNAVAILABLE);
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
      await linkPrivy(o.db, { privyId: who.privyId, email: who.email, wallets });
      const solana = wallets.find((w) => w.chain === "solana");
      const code = String(b.call ?? "").trim().toLowerCase();
      let callResult: string | null = null;
      if (solana && CALL_CODE_RE.test(code)) {
        // Best effort: an account that already has a call, already traded or came from Robinhood keeps what it has.
        callResult = await attribute(o.db, solana, code, { proof: "privy", message: who.privyId }).then(
          () => "attributed",
          (e) => (e instanceof IdentityError ? e.code : Promise.reject(e)),
        );
      }
      return c.json({ ...(solana ? await walletIdentity(o.db, solana) : { known: true, call: null, chains: [] }), callResult });
    } catch (e) {
      return caught(c, e);
    }
  });

  app.get("/api/identity/:chain/:address", async (c) => {
    if (!readLimit.allow(ipOf(c))) return fail(c, "RATE_LIMITED", "Too many requests.");
    try {
      return c.json(await walletIdentity(o.db, normalizeWallet(c.req.param("chain"), c.req.param("address"))));
    } catch (e) {
      return caught(c, e);
    }
  });

  // ---------------------------------------------------------------- admin

  const admin = (c: AppContext) => o.auth.who(c.req.header("authorization"));

  app.get("/api/admin/calls", async (c) => {
    if (!admin(c)) return fail(c, "UNAUTHORIZED", "Sign in again.");
    return c.json({ calls: await callStats(o.db) });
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
    const notes = String(b.notes ?? "").slice(0, 2_000);
    await upsertCall(o.db, { code, name, shareBps, payoutChain: payout?.chain ?? null, payoutAddress: payout?.address ?? null, active: b.active !== false, notes }, who);
    return c.json(await getCall(o.db, code));
  });

  app.get("/api/admin/calls/:code/users", async (c) => {
    if (!admin(c)) return fail(c, "UNAUTHORIZED", "Sign in again.");
    return c.json({ users: await callUsers(o.db, c.req.param("code").toLowerCase()) });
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
      const results = await importAttributions(o.db, rows, who);
      return c.json({ results: results.map((r) => ({ chain: r.wallet.chain, address: r.wallet.address, call: r.code, result: r.result })) });
    } catch (e) {
      return caught(c, e);
    }
  });
}
