/**
 * Points for posting on X.
 * - 250 points per post, at most one every 10 minutes per wallet, no cap. Each post counts once.
 * - The post must carry the wallet's code (#TB + 6 hex, derived from the wallet) and mention TradrBot (the handle or
 *   tradrbot.com): the code ties the post to the wallet, so nobody needs to sign anything.
 * - Only wallets that have traded at least once earn from posting.
 * - Checked through X's public oEmbed endpoint (no API key): it returns the post's text and author, and fails for
 *   deleted or private posts. The admin dashboard can void every post of an X account (abuse).
 *
 *   GET  /api/tweets/:user        the wallet's code, what it earned, when it can post again, its recent posts
 *   POST /api/tweets              { wallet, url }: checks the post and credits 250 points
 *   POST /api/admin/tweets/ban    { handle }: voids every post of that X account and refuses its next ones (admin)
 */
import { createHash } from "node:crypto";

import { isAddress } from "@solana/kit";

import { RateLimiter } from "../shared/http.js";
import { safeError } from "../shared/process.js";
import { ipOf, type App, type AppContext } from "./app.js";
import type { Db } from "./db.js";

export const TWEET = { points: 250n, cooldownSec: 600 } as const;

/** The wallet's code, the same for every post: "TB" + 6 uppercase hex of sha256(wallet). Solana addresses are case-sensitive, so it is hashed as is. */
export function tweetCode(wallet: string) {
  return `TB${createHash("sha256").update(wallet).digest("hex").slice(0, 6).toUpperCase()}`;
}

/** { handle, id } from a post link (x.com, twitter.com, mobile., fxtwitter…, with or without query), or null. */
export function parseTweetUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^(www|mobile)\./, "");
  if (!["x.com", "twitter.com", "fxtwitter.com", "vxtwitter.com", "fixupx.com"].includes(host)) return null;
  const m = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{5,25})\/?/);
  if (!m?.[1] || !m[2] || m[1].toLowerCase() === "i") return null;
  return { handle: m[1].toLowerCase(), id: m[2] };
}

/** What a post must contain, case-insensitive, in its oEmbed text. */
export function tweetQualifies(text: string, code: string, handle?: string | null) {
  const t = text.toLowerCase();
  return t.includes(code.toLowerCase()) && ((!!handle && t.includes(`@${handle.toLowerCase()}`)) || t.includes("tradrbot.com"));
}

/** Seconds until this wallet can be credited again (0 = now), from its last credited post. */
export function cooldownLeft(lastAt: Date | null, now = Date.now()) {
  if (!lastAt) return 0;
  return Math.max(0, Math.ceil((lastAt.getTime() + TWEET.cooldownSec * 1000 - now) / 1000));
}

/** Plain text of oEmbed html: tags dropped, entities decoded (enough for the checks above). */
export function oembedText(html: string) {
  return html
    .replace(/<a [^>]*href="([^"]*)"[^>]*>/gi, " $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&mdash;/g, "—")
    .replace(/\s+/g, " ")
    .trim();
}

export type FetchTweet = (handle: string, id: string) => Promise<{ author: string; text: string } | null>;

/** The post's author (lowercase handle) and text from X's oEmbed; null when it doesn't exist or isn't public. */
export const fetchTweet: FetchTweet = async (handle, id) => {
  const target = `https://x.com/${handle}/status/${id}`;
  const res = await fetch(`https://publish.x.com/oembed?omit_script=1&dnt=true&url=${encodeURIComponent(target)}`, {
    headers: { accept: "application/json" },
    redirect: "follow",
    signal: AbortSignal.timeout(8_000),
  });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`oembed ${res.status}`);
  const body = (await res.json()) as { author_url?: string; html?: string };
  const author = body.author_url?.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/i)?.[1]?.toLowerCase();
  if (!author || !body.html) return null;
  return { author, text: oembedText(body.html) };
};

/** Every counted post as (wallet, points, unix seconds credited): the season adds them to the totals. */
export async function tweetPoints(db: Db) {
  const { rows } = await db.query(`SELECT wallet, points, extract(epoch FROM created_at)::bigint AS at FROM tweet WHERE NOT voided`);
  return (rows as { wallet: string; points: string; at: string }[]).map((r) => ({ wallet: r.wallet, points: BigInt(r.points), at: BigInt(r.at) }));
}

export function tweetRoutes(
  app: App,
  o: { db: Db; isAdmin: (authorization: string | undefined) => unknown; onChange: () => void; fetchTweet?: FetchTweet; handle?: string },
) {
  const { db } = o;
  const fetch = o.fetchTweet ?? fetchTweet;
  // TradrBot's X account (TWEET_HANDLE); without it a post qualifies by linking tradrbot.com.
  const handle = (o.handle ?? process.env.TWEET_HANDLE ?? "").replace(/^@/, "") || null;
  const ipLimit = new RateLimiter(10, 0.2);
  const busy = new Set<string>(); // one submission per wallet at a time: the cooldown check and the insert can't interleave
  const bad = (c: AppContext, code: string, message: string, status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503 = 400) => c.json({ code, message }, status);

  const lastAt = async (wallet: string) => {
    const { rows } = await db.query(`SELECT max(created_at) AS at FROM tweet WHERE wallet = $1 AND NOT voided`, [wallet]);
    const at = (rows[0] as { at: Date | string | null } | undefined)?.at;
    return at ? new Date(at) : null;
  };
  const trades = async (wallet: string) => {
    const { rows } = await db.query(`SELECT trades FROM trader WHERE address = $1`, [wallet]);
    return Number((rows[0] as { trades?: number } | undefined)?.trades ?? 0);
  };
  const banned = async (h: string) => (await db.query(`SELECT 1 FROM tweet_ban WHERE handle = $1`, [h.toLowerCase()])).rowCount! > 0;

  app.get("/api/tweets/:user", async (c) => {
    const user = c.req.param("user") ?? "";
    if (!isAddress(user)) return bad(c, "INVALID_REQUEST", "Invalid wallet address.");
    try {
      const [{ rows }, last, n] = await Promise.all([
        db.query(`SELECT tweet_id, handle, points, voided, created_at FROM tweet WHERE wallet = $1 ORDER BY created_at DESC LIMIT 20`, [user]),
        lastAt(user),
        trades(user),
      ]);
      const list = rows as { tweet_id: string; handle: string; points: string; voided: boolean; created_at: Date | string }[];
      const counted = list.filter((r) => !r.voided);
      return c.json({
        code: tweetCode(user),
        handle,
        points: counted.reduce((s, r) => s + BigInt(r.points), 0n).toString(),
        count: counted.length,
        waitSec: cooldownLeft(last),
        eligible: n > 0,
        rules: { points: Number(TWEET.points), cooldownSec: TWEET.cooldownSec },
        recent: list.slice(0, 10).map((r) => ({
          id: r.tweet_id,
          url: `https://x.com/${r.handle}/status/${r.tweet_id}`,
          points: r.points.toString(),
          voided: r.voided,
          at: Math.floor(new Date(r.created_at).getTime() / 1000),
        })),
      });
    } catch (e) {
      console.error(`[tweets] ${user}: ${safeError(e)}`);
      return bad(c, "INTERNAL_ERROR", "Something went wrong. Please try again.", 500);
    }
  });

  app.post("/api/tweets", async (c) => {
    if (!ipLimit.allow(ipOf(c))) return bad(c, "RATE_LIMITED", "Too many attempts. Please wait a minute.", 429);
    const b = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const user = String(b.wallet ?? "");
    if (!isAddress(user)) return bad(c, "INVALID_REQUEST", "Invalid wallet address.");
    const link = parseTweetUrl(String(b.url ?? ""));
    if (!link) return bad(c, "INVALID_TWEET", "Paste the link of your post on X (x.com/…/status/…).");
    if (busy.has(user)) return bad(c, "BUSY", "Checking your last post. One moment.", 429);
    busy.add(user);
    try {
      if ((await trades(user)) === 0) return bad(c, "NO_TRADES", "Make your first trade, then post to earn points.", 403);
      const wait = cooldownLeft(await lastAt(user));
      if (wait > 0) return bad(c, "COOLDOWN", `One post every ${TWEET.cooldownSec / 60} minutes. Try again in ${Math.ceil(wait / 60)} min.`, 429);
      if (await banned(link.handle)) return bad(c, "BANNED", "Posts from this account don't earn points.", 403);
      let tweet;
      try {
        tweet = await fetch(link.handle, link.id);
      } catch (e) {
        console.error(`[tweets] oembed ${link.id}: ${safeError(e)}`);
        return bad(c, "X_UNAVAILABLE", "Couldn't reach X right now. Try again in a minute.", 503);
      }
      if (!tweet) return bad(c, "NOT_FOUND", "We couldn't find that post. Is it public?", 404);
      if (await banned(tweet.author)) return bad(c, "BANNED", "Posts from this account don't earn points.", 403);
      const code = tweetCode(user);
      if (!tweetQualifies(tweet.text, code, handle)) {
        return bad(c, "MISSING_CODE", `Your post needs your code #${code} and ${handle ? `@${handle} or ` : ""}a tradrbot.com link.`, 422);
      }
      const added = await db.query(`INSERT INTO tweet (tweet_id, wallet, handle, points) VALUES ($1, $2, $3, $4) ON CONFLICT (tweet_id) DO NOTHING`, [
        link.id,
        user,
        tweet.author,
        TWEET.points.toString(),
      ]);
      if (added.rowCount !== 1) return bad(c, "ALREADY_USED", "This post already earned its points.", 409);
      o.onChange();
      return c.json({ ok: true, points: TWEET.points.toString(), nextInSec: TWEET.cooldownSec });
    } catch (e) {
      console.error(`[tweets] submit: ${safeError(e)}`);
      return bad(c, "INTERNAL_ERROR", "Something went wrong. Please try again.", 500);
    } finally {
      busy.delete(user);
    }
  });

  // Abuse: void every post of an X account (their points leave the totals) and refuse its next ones.
  app.post("/api/admin/tweets/ban", async (c) => {
    if (!o.isAdmin(c.req.header("authorization"))) return bad(c, "UNAUTHORIZED", "Sign in again.", 401);
    const b = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const h = String(b.handle ?? "").trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9_]{1,15}$/.test(h)) return bad(c, "INVALID_REQUEST", "Write the X handle, e.g. @someone.");
    await db.query(`INSERT INTO tweet_ban (handle) VALUES ($1) ON CONFLICT DO NOTHING`, [h]);
    const voided = (await db.query(`UPDATE tweet SET voided = true WHERE handle = $1 AND NOT voided`, [h])).rowCount ?? 0;
    o.onChange();
    return c.json({ handle: h, voided });
  });
}
