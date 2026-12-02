/**
 * Public profiles (usernames signed by the wallet):
 *   GET  /api/profile/:wallet                 the wallet's profile (username null if none)
 *   GET  /api/profile/by-username/:username   resolves /u/:username to a wallet
 *   POST /api/profile/challenge               { wallet, username } → { challengeId, nonce, expires, message, expiresAt }
 *   PUT  /api/profile/username                { wallet, username, challengeId, signature }: the wallet's `signMessage` of
 *                                             `profileMessage` (built by the app itself from nonce + expires)
 */
import { isAddress } from "@solana/kit";
import type { Context } from "hono";

import { cluster, envNumber } from "../../shared/config.js";
import { RateLimiter } from "../../shared/http.js";
import { profileMessage, verifyMessage } from "../messages.js";
import { ipOf, type App, type AppContext } from "../app.js";
import { UsernameTaken, type Profile, type Store } from "../store.js";

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,23}$/;

/** System names, brand names and anything that could pass for an official account. */
const RESERVED = new Set([
  "admin", "administrator", "root", "system", "support", "help", "helpdesk", "staff", "team", "official", "mod", "moderator",
  "security", "abuse", "api", "app", "www", "mail", "status", "docs", "blog", "news", "about", "terms", "privacy", "legal",
  "settings", "profile", "profiles", "user", "users", "u", "me", "account", "wallet", "login", "logout", "signup", "register",
  "null", "undefined", "anonymous", "unknown", "test", "owner", "guardian", "relayer", "keeper", "keepers", "liquidator",
  "indexer", "oracle", "pyth", "exchange", "tradrbot", "tradr", "tradr.bot", "tradr-bot", "tradr_bot",
  "tb", "tbot", "solana", "usdg", "bot", "bots",
]);

export function checkUsername(raw: unknown): { ok: true; username: string } | { ok: false; message: string } {
  if (typeof raw !== "string") return { ok: false, message: "Username must be a string." };
  const username = raw.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    return { ok: false, message: "Username must be 3-24 characters: lowercase letters, numbers, dot, hyphen or underscore, starting with a letter or number." };
  }
  if (RESERVED.has(username) || /^tradr[._-]?bot/.test(username)) return { ok: false, message: "This username is reserved." };
  return { ok: true, username };
}

const STATUS = { INVALID_REQUEST: 400, INVALID_USERNAME: 400, INVALID_SIGNATURE: 401, PROFILE_NOT_FOUND: 404, USERNAME_TAKEN: 409, CHALLENGE_EXPIRED: 410, CHANGE_TOO_SOON: 429, RATE_LIMITED: 429 } as const;
const fail = (c: Context, code: keyof typeof STATUS, message: string) => c.json({ code, message }, STATUS[code]);
const out = (p: Profile) => ({ wallet: p.wallet, username: p.username, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString() });

export function profileRoutes(app: App, store: Store) {
  const ttl = envNumber("PROFILE_CHALLENGE_TTL_SECONDS", 600);
  const cooldown = envNumber("PROFILE_CHANGE_COOLDOWN_HOURS", 24) * 3600;
  const writeIp = new RateLimiter(10, 0.2);
  const writeWallet = new RateLimiter(5, 0.05);
  const allowed = (c: AppContext, wallet: string) => writeIp.allow(ipOf(c)) && writeWallet.allow(wallet);
  const body = async (c: Context) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const notFound = (c: Context) => fail(c, "PROFILE_NOT_FOUND", "No profile with that username.");
  setInterval(() => void store.pruneChallenges().catch(() => {}), 10 * 60_000).unref();

  // Before /:wallet so "by-username" is never read as a wallet.
  app.get("/api/profile/by-username/:username", async (c) => {
    const check = checkUsername(c.req.param("username"));
    const p = check.ok ? await store.byUsername(check.username) : undefined;
    return p ? c.json(out(p)) : notFound(c);
  });

  app.get("/api/profile/:wallet", async (c) => {
    const wallet = c.req.param("wallet");
    if (!isAddress(wallet)) return fail(c, "INVALID_REQUEST", "Invalid wallet address.");
    const p = await store.byWallet(wallet);
    return c.json(p ? out(p) : { wallet, username: null, createdAt: null, updatedAt: null });
  });

  app.post("/api/profile/challenge", async (c) => {
    const b = await body(c);
    const wallet = String(b.wallet ?? "");
    if (!isAddress(wallet)) return fail(c, "INVALID_REQUEST", "Invalid wallet address.");
    if (!allowed(c, wallet)) return fail(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.");
    const check = checkUsername(b.username);
    if (!check.ok) return fail(c, "INVALID_USERNAME", check.message);
    const owner = await store.byUsername(check.username);
    if (owner && owner.wallet !== wallet) return fail(c, "USERNAME_TAKEN", "This username is already in use.");
    const ch = await store.createChallenge(wallet, check.username, ttl);
    const expires = Math.floor(ch.expiresAt.getTime() / 1000);
    return c.json({ challengeId: ch.id, nonce: ch.nonce, expires, message: profileMessage(wallet, ch.username, ch.nonce, expires, cluster()), expiresAt: ch.expiresAt.toISOString() });
  });

  app.put("/api/profile/username", async (c) => {
    const b = await body(c);
    const wallet = String(b.wallet ?? "");
    if (!isAddress(wallet)) return fail(c, "INVALID_REQUEST", "Invalid wallet address.");
    if (!allowed(c, wallet)) return fail(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.");
    const check = checkUsername(b.username);
    if (!check.ok) return fail(c, "INVALID_USERNAME", check.message);
    if (typeof b.challengeId !== "string" || !/^[0-9a-f-]{36}$/i.test(b.challengeId)) return fail(c, "INVALID_REQUEST", "Invalid challengeId.");
    const expired = () => fail(c, "CHALLENGE_EXPIRED", "This challenge has expired or was already used. Request a new one.");
    const ch = await store.challenge(b.challengeId);
    if (!ch || ch.usedAt || ch.expiresAt.getTime() <= Date.now()) return expired();
    if (ch.wallet !== wallet || ch.username !== check.username) return fail(c, "INVALID_REQUEST", "Wallet or username does not match the challenge.");
    const message = profileMessage(wallet, ch.username, ch.nonce, Math.floor(ch.expiresAt.getTime() / 1000), cluster());
    if (!(await verifyMessage(wallet, message, b.signature))) return fail(c, "INVALID_SIGNATURE", "The signature does not belong to this wallet.");

    const current = await store.byWallet(wallet);
    if (current?.username === check.username) {
      await store.consumeChallenge(ch.id);
      return c.json(out(current));
    }
    if (current && Date.now() - current.updatedAt.getTime() < cooldown * 1000) {
      return fail(c, "CHANGE_TOO_SOON", `You can change your username again after ${new Date(current.updatedAt.getTime() + cooldown * 1000).toISOString()}.`);
    }
    const taken = await store.byUsername(check.username);
    if (taken && taken.wallet !== wallet) return fail(c, "USERNAME_TAKEN", "This username is already in use.");
    if (!(await store.consumeChallenge(ch.id))) return expired();
    try {
      return c.json(out(await store.setUsername(wallet, check.username)));
    } catch (e) {
      if (e instanceof UsernameTaken) return fail(c, "USERNAME_TAKEN", "This username is already in use.");
      throw e;
    }
  });
}
