import { describe, expect, it } from "vitest";

import { cooldownLeft, oembedText, parseTweetUrl, TWEET, tweetCode, tweetQualifies } from "../src/indexer/tweets.js";

const W = "CYpLyFsTRAPAd8x3zVo7CKpQnBMBSU6vpqpa6LNiEvpc";

describe("posts on X", () => {
  it("code is stable per wallet, TB + 6 hex", () => {
    expect(tweetCode(W)).toMatch(/^TB[0-9A-F]{6}$/);
    expect(tweetCode(W)).toBe(tweetCode(W));
    expect(tweetCode(W)).not.toBe(tweetCode("27EXpuT1z9zCJj8XvaHAeqAi1RuMCxjdegYcx47y2Ty8"));
  });

  it("links from x.com, twitter.com, mobile and fx mirrors", () => {
    expect(parseTweetUrl("https://x.com/Someone_1/status/1861234567890123456?s=46&t=abc")).toEqual({ handle: "someone_1", id: "1861234567890123456" });
    expect(parseTweetUrl("https://mobile.twitter.com/a/status/123456789")).toEqual({ handle: "a", id: "123456789" });
    expect(parseTweetUrl(" https://fxtwitter.com/abc/status/123456789/photo/1 ")).toEqual({ handle: "abc", id: "123456789" });
    for (const bad of ["https://x.com/i/status/123456789", "https://evil.com/a/status/123456789", "x.com/a/status/1", "javascript:alert(1)", "https://x.com/a"]) {
      expect(parseTweetUrl(bad)).toBeNull();
    }
  });

  it("needs the code and TradrBot (handle or site)", () => {
    const code = tweetCode(W);
    expect(tweetQualifies(`Going long on @TradrBot #${code}`, code, "tradrbot")).toBe(true);
    expect(tweetQualifies(`1000x on tradrbot.com/?ref=x #${code.toLowerCase()}`, code)).toBe(true);
    expect(tweetQualifies(`Going long on @TradrBot #${code}`, code)).toBe(false);
    expect(tweetQualifies(`Going long on @TradrBot`, code, "tradrbot")).toBe(false);
    expect(tweetQualifies(`#${code} nice`, code)).toBe(false);
  });

  it("oEmbed html to text keeps link targets and visible text", () => {
    const t = oembedText('<blockquote><p>Long BTC <a href="https://twitter.com/hashtag/TBABC123?src=hash">#TBABC123</a> <a href="https://t.co/x">tradrbot.com/?ref=bob</a> &amp; more</p>&mdash; Bob (@bob)</blockquote>');
    expect(t).toContain("#TBABC123");
    expect(t).toContain("tradrbot.com/?ref=bob");
    expect(t).toContain("& more");
  });

  it("one post every 10 minutes", () => {
    const now = 1_000_000_000;
    expect(cooldownLeft(null, now)).toBe(0);
    expect(cooldownLeft(new Date(now - 60_000), now)).toBe(TWEET.cooldownSec - 60);
    expect(cooldownLeft(new Date(now - TWEET.cooldownSec * 1000), now)).toBe(0);
  });
});
