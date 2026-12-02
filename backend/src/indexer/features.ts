/**
 * Launch switches: trading, profiles and points are always on; referrals, NFTs and agents are turned on a few days
 * apart. A switch saved by the admin dashboard wins; without one, FEATURES (comma-separated) lists what is on.
 *   GET /api/features   { referrals, nft, agents }
 * While a switch is off, its actions are refused server side too (accepting invites, registering or launching agents)
 * and the agent runner idles.
 */
import type { App } from "./app.js";

export const FEATURES = ["referrals", "nft", "agents"] as const;
export type Feature = (typeof FEATURES)[number];

export function createFeatures(store: { featureFlags(): Promise<Record<string, boolean>> }, fromEnv = process.env.FEATURES ?? "", cacheMs = 10_000) {
  const listed = new Set(fromEnv.split(",").map((s) => s.trim()).filter(Boolean));
  let cached: { at: number; v: Record<Feature, boolean> } | undefined;
  async function all() {
    if (cached && Date.now() - cached.at < cacheMs) return cached.v;
    const saved = await store.featureFlags().catch(() => ({}) as Record<string, boolean>);
    const v = Object.fromEntries(FEATURES.map((f) => [f, saved[f] ?? listed.has(f)])) as Record<Feature, boolean>;
    cached = { at: Date.now(), v };
    return v;
  }
  return { all, on: async (f: Feature) => (await all())[f], forget: () => (cached = undefined) };
}
export type Features = ReturnType<typeof createFeatures>;

export const comingSoon = (what: string) => ({ code: "COMING_SOON", message: `${what} open soon. Stay tuned.` });

export function featureRoutes(app: App, features: Features) {
  app.get("/api/features", async (c) => c.json(await features.all()));
}
