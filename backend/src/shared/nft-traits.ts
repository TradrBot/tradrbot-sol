/**
 * Season 1 trait table of the TradrBot bots, the same as the EVM `contracts/scripts/nft-traits.ts`. The order IS the
 * trait index stored in each asset: never reorder. Optional layers start with "none" (index 0); hair has "none" with
 * weight 0, used only under a hat that covers the head. Rarity weights: common 100, rare 25, epic 6, legendary 1.
 * The EVM contract rolled traits on-chain; here the keeper rolls them (crypto randomness) and writes them to the
 * asset's Attributes plugin, where anyone can read them.
 */
import { randomInt } from "node:crypto";

const RARITY = { comun: 100, raro: 25, epic: 6, legend: 1 } as const;
export type Rarity = keyof typeof RARITY;
type Option = { name: string; weight: number; rarity: Rarity };

/** Files are named <layer><rarity><n> (e.g. pelocomun3); a legendary with a single piece has no number. */
function pieces(layer: string, counts: Partial<Record<Rarity, number>>): Option[] {
  const out: Option[] = [];
  for (const rarity of ["comun", "raro", "epic", "legend"] as Rarity[]) {
    const n = counts[rarity] ?? 0;
    for (let i = 1; i <= n; i++) out.push({ name: rarity === "legend" && n === 1 ? `${layer}legend` : `${layer}${rarity}${i}`, weight: RARITY[rarity], rarity });
  }
  return out;
}

/** "none" weight so that the layer shows up with probability `p`. */
const noneFor = (items: Option[], p: number) => Math.round((items.reduce((s, i) => s + i.weight, 0) * (1 - p)) / p);

function optional(layer: string, counts: Partial<Record<Rarity, number>>, p: number): Option[] {
  const items = pieces(layer, counts);
  return [{ name: "none", weight: noneFor(items, p), rarity: "comun" }, ...items];
}

export const LAYERS: readonly { key: string; options: Option[] }[] = [
  { key: "background", options: pieces("fondo", { comun: 6, raro: 3, epic: 2, legend: 1 }) },
  { key: "outfit", options: pieces("traje", { comun: 7, raro: 5, epic: 3, legend: 1 }) },
  { key: "eyes", options: pieces("ojos", { comun: 5, raro: 3, epic: 2, legend: 2 }) },
  { key: "hair", options: [{ name: "none", weight: 0, rarity: "comun" }, ...pieces("pelo", { comun: 8, raro: 5, epic: 3, legend: 2 })] },
  { key: "hat", options: optional("gorra", { comun: 7, raro: 5, epic: 3, legend: 1 }, 0.5) },
  { key: "glasses", options: optional("lentes", { comun: 4, raro: 2, epic: 1, legend: 1 }, 0.35) },
  { key: "accessory", options: optional("accesorio", { comun: 6, raro: 4, epic: 3, legend: 1 }, 0.4) },
  { key: "detail", options: optional("detalle", { comun: 4, raro: 2, epic: 1, legend: 1 }, 0.3) },
];
const HAIR = 3;
const HAT = 4;

/** Hats that leave the hair visible: visor, headband, gamer headset, AI halo. */
const OPEN_HATS = new Set(["gorracomun4", "gorracomun6", "gorrararo4", "gorralegend"]);

/** One index per layer, weighted. `rand(n)` returns an integer in [0, n). */
export function rollTraits(rand: (n: number) => number = randomInt): number[] {
  const t = LAYERS.map((layer) => {
    const total = layer.options.reduce((s, o) => s + o.weight, 0);
    let r = rand(total);
    return layer.options.findIndex((o) => (r -= o.weight) < 0);
  });
  if (t[HAT] !== 0 && !OPEN_HATS.has(LAYERS[HAT]!.options[t[HAT]!]!.name)) t[HAIR] = 0;
  return t;
}
