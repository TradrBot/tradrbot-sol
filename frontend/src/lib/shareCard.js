// The TradrBot share card: a 1200×630 PNG (the size X and Telegram preview). The in-app preview shows this same image.
//
// Three looks (`look`): "nft" is built around the account's NFT (its office background blurred and darkened, the bot
// cut out and standing large on the right); "logo" puts the TradrBot mascot there on a plain dark card; "plain" is text
// only. The result and the stats always sit on the left.
const W = 1200;
const H = 630;
const RARITY = { Legendary: { label: "LEGENDARY", color: "#f5c542" }, Epic: { label: "EPIC", color: "#c084fc" }, Rare: { label: "RARE", color: "#60a5fa" } };
const TONE = { up: "#3ddc84", down: "#ff5c5c", flat: "#ffffff" };

const loadImage = (src, crossOrigin = false) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    // The NFT comes from the API (another origin): without CORS the canvas could not be exported.
    if (crossOrigin) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** A small rounded label (brand id, rarity). Returns its width. */
function pill(ctx, x, y, text, { color = "rgba(255,255,255,.86)", fill = "rgba(255,255,255,.08)", stroke = "rgba(255,255,255,.16)" } = {}) {
  ctx.font = "600 15px 'JetBrains Mono', ui-monospace, monospace";
  const w = ctx.measureText(text).width + 28;
  roundRect(ctx, x, y - 22, w, 32, 16);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fillText(text, x + 14, y);
  return w;
}

/** Best rarity among the bot's traits (from its metadata), or null when they are all common. */
async function bestRarity(metadataUrl) {
  try {
    const meta = await (await fetch(metadataUrl)).json();
    for (const r of ["Legendary", "Epic", "Rare"]) if (meta.attributes?.some((a) => a.rarity === r)) return r;
  } catch { /* the card works without it */ }
  return null;
}

/**
 * `bot` is the NFT image URL (…/api/nft/<id>.png); the cut-out (…/<id>.bot.png), the background (…/<id>.bg.png) and the
 * metadata (…/<id>) come from the same place. Without a bot the "nft" look falls back to "logo".
 * `stats` are up to 3 chips: [label, value, gold?]. `title` may be empty (name hidden).
 */
export async function drawShareCard({ title, value, tone, detail, stats = [], bot, botId, look = "nft" }) {
  await document.fonts?.ready;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const base = look === "nft" ? bot?.replace(/\.png$/, "") : null;
  const [bg, cut, rarity, logo] = await Promise.all([
    base ? loadImage(`${base}.bg.png`, true).catch(() => null) : null,
    base ? loadImage(`${base}.bot.png`, true).catch(() => null) : look === "plain" ? null : loadImage("/brand/tradrbot.webp").catch(() => null),
    base ? bestRarity(base) : null,
    loadImage("/brand/tradrbot-128.png").catch(() => null),
  ]);

  // Background: the bot's own office, blurred and darkened; plain ink without a bot.
  ctx.fillStyle = "#07080b";
  ctx.fillRect(0, 0, W, H);
  if (bg) {
    ctx.save();
    ctx.filter = "blur(16px) brightness(0.62) saturate(1.15)";
    ctx.drawImage(bg, -40, -325, W + 80, W + 80);
    ctx.restore();
  }
  // Dark on the left for the text, the scene showing through on the right.
  const shade = ctx.createLinearGradient(0, 0, W, 0);
  shade.addColorStop(0, "rgba(6,7,10,0.94)");
  shade.addColorStop(0.42, "rgba(6,7,10,0.78)");
  shade.addColorStop(0.75, "rgba(6,7,10,0.25)");
  shade.addColorStop(1, "rgba(6,7,10,0.1)");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, W, H);
  const vignette = ctx.createRadialGradient(W * 0.72, H * 0.45, 120, W * 0.6, H * 0.5, 760);
  vignette.addColorStop(0, "rgba(0,0,0,0)");
  vignette.addColorStop(1, "rgba(0,0,0,0.55)");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, W, H);

  // The bot: large, bottom-anchored on the right, with a soft light behind it and a shadow under it.
  if (cut) {
    const size = base ? 620 : 420;
    const x = base ? 600 : 700;
    const y = base ? H - size + 4 : (H - size) / 2;
    const light = ctx.createRadialGradient(x + size * 0.55, y + size * 0.42, 20, x + size * 0.55, y + size * 0.42, size * 0.6);
    light.addColorStop(0, `${(rarity && RARITY[rarity].color) || "#ffffff"}38`);
    light.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = light;
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.55)";
    ctx.shadowBlur = 50;
    ctx.shadowOffsetY = 18;
    ctx.drawImage(cut, x, y, size, size);
    ctx.restore();
  }

  const X = 72;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";

  // Brand, bot number and its best rarity.
  if (logo) ctx.drawImage(logo, X, 52, 42, 42);
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 30px Inter, system-ui, sans-serif";
  ctx.fillText("TradrBot", X + 54, 84);
  let px = X;
  if (botId && base) px += pill(ctx, px, 152, `#${botId} · SEASON 1`) + 10;
  if (rarity) pill(ctx, px, 152, RARITY[rarity].label, { color: RARITY[rarity].color, fill: `${RARITY[rarity].color}1f`, stroke: `${RARITY[rarity].color}66` });

  // Who and the result.
  ctx.fillStyle = "rgba(255,255,255,0.72)";
  ctx.font = "500 30px Inter, system-ui, sans-serif";
  if (title) ctx.fillText(title, X, 236);
  const color = TONE[tone] ?? "#ffffff";
  let size = 124;
  ctx.font = `800 ${size}px Inter, system-ui, sans-serif`;
  const room = look === "plain" ? 1000 : 520;
  while (ctx.measureText(value).width > room && size > 64) ctx.font = `800 ${(size -= 4)}px Inter, system-ui, sans-serif`;
  ctx.save();
  ctx.shadowColor = `${color}66`;
  ctx.shadowBlur = 34;
  ctx.fillStyle = color;
  ctx.fillText(value, X - 4, 352);
  ctx.restore();
  ctx.fillStyle = "rgba(255,255,255,0.55)";
  ctx.font = "600 18px 'JetBrains Mono', ui-monospace, monospace";
  ctx.fillText(detail.toUpperCase(), X, 394);

  // Stats as glass chips; TradrBot Points in gold.
  stats.slice(0, 3).forEach(([label, v, gold], i) => {
    const cx = X + i * 172;
    roundRect(ctx, cx, 432, 158, 96, 18);
    ctx.fillStyle = gold ? "rgba(245,197,66,0.16)" : "rgba(255,255,255,0.06)";
    ctx.fill();
    ctx.strokeStyle = gold ? "rgba(245,197,66,0.65)" : "rgba(255,255,255,0.13)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = gold ? "rgba(255,215,94,0.85)" : "rgba(255,255,255,0.55)";
    ctx.font = "600 14px 'JetBrains Mono', ui-monospace, monospace";
    ctx.fillText(label.toUpperCase(), cx + 18, 464);
    ctx.fillStyle = gold ? "#ffd75e" : "#ffffff";
    let fs = 36;
    ctx.font = `800 ${fs}px Inter, system-ui, sans-serif`;
    while (ctx.measureText(v).width > 124 && fs > 22) ctx.font = `800 ${(fs -= 2)}px Inter, system-ui, sans-serif`;
    ctx.fillText(v, cx + 18, 508);
  });

  // Footer.
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.font = "700 16px 'JetBrains Mono', ui-monospace, monospace";
  ctx.fillText("MAKE DEFI GREAT AGAIN.", X, 588);
  ctx.fillStyle = "rgba(255,255,255,0.45)";
  ctx.font = "600 14px 'JetBrains Mono', ui-monospace, monospace";
  ctx.fillText("ON ROBINHOOD CHAIN", X + 252, 588);

  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}
