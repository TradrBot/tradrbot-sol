/** One package, one service per process: SERVICE=fair-oracle | prices | relayer | keepers | indexer, plus the one-off setups. */
import { safeError } from "./shared/process.js";

const services: Record<string, () => Promise<void>> = {
  "fair-oracle": async () => (await import("./fair-oracle/server.js")).startFairOracle(),
  prices: async () => (await import("./prices/server.js")).startPrices(),
  relayer: async () => (await import("./relayer/server.js")).startRelayer(),
  keepers: async () => (await import("./keepers/server.js")).startKeepers(),
  indexer: async () => (await import("./indexer/server.js")).startIndexer(),
  "nft-collection": async () => (await import("./keepers/nft-collection.js")).createCollectionCli(),
  "setup-localnet": async () => (await import("./scripts/setup-localnet.js")).setupLocalnet(),
};

const name = process.env.SERVICE ?? "";
const start = services[name];
if (!start) {
  console.error(`SERVICE must be one of: ${Object.keys(services).join(", ")}`);
  process.exit(1);
}
start().catch((e) => {
  console.error(`[${name}] failed to start: ${safeError(e)}`);
  process.exit(1);
});
