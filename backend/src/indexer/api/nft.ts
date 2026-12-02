/**
 * TradrBot bots (Metaplex Core): metadata and image of each bot, built from the traits in its Attributes plugin.
 * - GET /api/nft/:asset             metadata (what the asset's `uri` points to): name, image, attributes with rarity
 * - GET /api/nft/:asset.png         the image, layers composed in order (512×512 PNG, cached); .bot.png / .bg.png parts
 * - GET /api/nft/wallet/:address    { id, image, metadata } of the bot minted to that wallet, or 404
 * - GET /api/nft/:asset/layers      the bot's pieces { key, file, label, rarity } (for the mint reveal)
 * - GET /api/nft-art/table.json     every piece per layer; /api/nft-art/<file>.webp one layer
 * Same routes as the EVM indexer with the asset address as id. Without NFT_COLLECTION they answer 404.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchAsset, fetchAssetsByOwner, mplCore } from "@metaplex-foundation/mpl-core";
import { publicKey, type Umi } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { isAddress } from "@solana/kit";
import sharp from "sharp";

import { LAYERS } from "../../shared/nft-traits.js";
import { safeError } from "../../shared/process.js";
import { ipOf, type App } from "../app.js";
import { RateLimiter } from "../../shared/http.js";
import type { BotResolver } from "./leaderboard.js";

const ART = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../nft-art");
// Drawing order (bottom to top); the trait order is background, outfit, eyes, hair, hat, glasses, accessory, detail.
const ORDER = ["background", "outfit", "_head", "eyes", "detail", "hair", "glasses", "hat", "accessory"] as const;
const RARITY_LABEL: Record<string, string> = { comun: "Common", raro: "Rare", epic: "Epic", legend: "Legendary" };
const LAYER_LABEL: Record<string, string> = { background: "Background", outfit: "Outfit", eyes: "Eyes", hair: "Hair", hat: "Hat", glasses: "Glasses", accessory: "Accessory", detail: "Face detail" };

type Bot = { id: string; name: string; traits: number[]; mintedTo: string };

export function nftRoutes(app: App, o: { rpcUrl: string; collection?: string; publicUrl: string }): { botsOf: BotResolver } {
  const labels = JSON.parse(readFileSync(path.join(ART, "labels.json"), "utf8")) as Record<string, string>;
  const umi: Umi = createUmi(o.rpcUrl, "confirmed").use(mplCore());
  const bots = new Map<string, Bot>(); // asset → bot: traits never change
  const byWallet = new Map<string, { at: number; id: string | null }>();
  const images = new Map<string, Buffer>();
  const notFound = { code: "NotFound", message: "no such bot" };

  function botFrom(a: Awaited<ReturnType<typeof fetchAsset>>): Bot | undefined {
    if (a.updateAuthority.type !== "Collection" || a.updateAuthority.address !== o.collection) return undefined;
    const attrs = new Map((a.attributes?.attributeList ?? []).map((x) => [x.key, x.value]));
    return { id: a.publicKey, name: a.name, traits: LAYERS.map((l) => Number(attrs.get(l.key) ?? 0)), mintedTo: attrs.get("minted_to") ?? a.owner };
  }

  async function bot(id: string): Promise<Bot | undefined> {
    if (!bots.has(id)) {
      const b = botFrom(await fetchAsset(umi, publicKey(id)).catch(() => undefined as never));
      if (!b) return undefined;
      bots.set(id, b);
    }
    return bots.get(id);
  }

  const pieces = (traits: number[]) =>
    Object.fromEntries(LAYERS.map((l, i) => [l.key, l.options[traits[i] ?? 0]]).filter(([, opt]) => opt && (opt as { name: string }).name !== "none")) as Record<string, { name: string; rarity: string }>;

  async function render(b: Bot, part: "full" | "bot" | "bg") {
    const key = `${b.id}:${part}`;
    const hit = images.get(key);
    if (hit) return hit;
    const p = pieces(b.traits);
    const files = ORDER.map((k) => (k === "_head" ? "_cabeza" : p[k]?.name)).filter(Boolean) as string[];
    const layers = part === "bg" ? files.slice(0, 1) : part === "bot" ? files.slice(1) : files;
    const base =
      part === "bot" ? sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }) : sharp(path.join(ART, `${layers.shift()}.webp`));
    const png = await base.composite(layers.map((f) => ({ input: path.join(ART, `${f}.webp`) }))).png({ compressionLevel: 9 }).toBuffer();
    if (images.size > 5_000) images.clear();
    images.set(key, png);
    return png;
  }

  function metadata(b: Bot) {
    const p = pieces(b.traits);
    return {
      name: b.name,
      description: "A TradrBot trader. One per account, minted when the account opens. Season 1.",
      image: `${o.publicUrl}/api/nft/${b.id}.png`,
      attributes: LAYERS.filter((l) => p[l.key]).map((l) => ({ trait_type: LAYER_LABEL[l.key] ?? l.key, value: labels[p[l.key]!.name] ?? p[l.key]!.name, rarity: RARITY_LABEL[p[l.key]!.rarity] })),
    };
  }

  /** The wallet's bot (soulbound: owner = the wallet it was minted to). Misses are re-checked after a minute. */
  async function botOf(wallet: string): Promise<Bot | undefined> {
    const hit = byWallet.get(wallet);
    if (!hit || (!hit.id && Date.now() - hit.at > 60_000)) {
      const found = (await fetchAssetsByOwner(umi, publicKey(wallet), { skipDerivePlugins: true })).map(botFrom).find((b) => b?.mintedTo === wallet);
      if (found) bots.set(found.id, found);
      // Bounded, oldest out first: arbitrary addresses must not grow it without limit.
      byWallet.delete(wallet);
      byWallet.set(wallet, { at: Date.now(), id: found?.id ?? null });
      if (byWallet.size > 20_000) byWallet.delete(byWallet.keys().next().value!);
    }
    const id = byWallet.get(wallet)!.id;
    return id ? bot(id) : undefined;
  }

  const artFiles = new Set(["_cabeza", ...LAYERS.flatMap((l) => l.options.map((x) => x.name).filter((n) => n !== "none"))]);
  const artTable = {
    layers: LAYERS.map((l) => ({
      key: l.key,
      label: LAYER_LABEL[l.key] ?? l.key,
      options: l.options.filter((x) => x.name !== "none").map((x) => ({ file: x.name, label: labels[x.name] ?? x.name, rarity: x.rarity })),
    })),
  };
  app.get("/api/nft-art/:file", (c) => {
    const file = c.req.param("file");
    if (file === "table.json") return c.json(artTable, 200, { "cache-control": "public, max-age=3600" });
    const name = file.replace(/\.webp$/, "");
    if (!file.endsWith(".webp") || !artFiles.has(name)) return c.json({ code: "NotFound", message: "no such layer" }, 404);
    return c.body(new Uint8Array(readFileSync(path.join(ART, `${name}.webp`))), 200, { "content-type": "image/webp", "cache-control": "public, max-age=31536000, immutable" });
  });

  // Each uncached wallet costs an RPC scan by owner.
  const walletLimiter = new RateLimiter(20, 2);
  app.get("/api/nft/wallet/:address", async (c) => {
    if (!walletLimiter.allow(ipOf(c))) return c.json({ code: "RATE_LIMITED", message: "Too many requests. Please slow down." }, 429);
    if (!o.collection) return c.json({ code: "NotFound", message: "no NFT on this cluster" }, 404);
    const wallet = c.req.param("address");
    if (!isAddress(wallet)) return c.json({ code: "BadRequest", message: "invalid address" }, 400);
    try {
      const b = await botOf(wallet);
      if (!b) return c.json({ code: "NotFound", message: "this wallet has no bot yet" }, 404);
      return c.json({ id: b.id, image: `${o.publicUrl}/api/nft/${b.id}.png`, metadata: metadata(b) });
    } catch (e) {
      console.error(`[nft] wallet ${wallet}: ${safeError(e)}`);
      return c.json({ code: "Unknown", message: "nft error" }, 500);
    }
  });

  app.get("/api/nft/:id/layers", async (c) => {
    const id = c.req.param("id");
    if (!o.collection || !isAddress(id)) return c.json(notFound, 404);
    const b = await bot(id);
    if (!b) return c.json(notFound, 404);
    const p = pieces(b.traits);
    const layers = LAYERS.filter((l) => p[l.key]).map((l) => ({ key: l.key, file: p[l.key]!.name, label: labels[p[l.key]!.name] ?? p[l.key]!.name, rarity: p[l.key]!.rarity }));
    return c.json({ id, layers }, 200, { "cache-control": "public, max-age=31536000, immutable" });
  });

  app.get("/api/nft/:file", async (c) => {
    const file = c.req.param("file");
    const png = file.endsWith(".png");
    const part = file.endsWith(".bot.png") ? "bot" : file.endsWith(".bg.png") ? "bg" : "full";
    const id = png ? file.replace(/(\.bot|\.bg)?\.png$/, "") : file;
    if (!o.collection || !isAddress(id)) return c.json(notFound, 404);
    try {
      const b = await bot(id);
      if (!b) return c.json(notFound, 404);
      if (!png) return c.json(metadata(b), 200, { "cache-control": "public, max-age=300" });
      return c.body(new Uint8Array(await render(b, part)), 200, { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" });
    } catch (e) {
      console.error(`[nft] ${file}: ${safeError(e)}`);
      return c.json({ code: "Unknown", message: "nft error" }, 500);
    }
  });

  const botsOf: BotResolver = async (wallets) => {
    const out = new Map<string, { id: string; image: string } | null>();
    if (!o.collection) return out;
    await Promise.all(wallets.map(async (w) => {
      const b = await botOf(w).catch(() => undefined);
      out.set(w, b ? { id: b.id, image: `${o.publicUrl}/api/nft/${b.id}.png` } : null);
    }));
    return out;
  };
  return { botsOf };
}
