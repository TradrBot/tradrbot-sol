/**
 * Keepers: liquidator (on every price), and on a loop, one transaction at a time with the keeper wallet: harvester,
 * market-risk sizing, points-rewards rounds and the NFT minter. Each task acts only if the wallet holds its role
 * (market_keeper, distributor, collection authority); `liquidate` and `harvest` are open to anyone.
 * GET /health on KEEPERS_PORT.
 */
import { createServer } from "node:http";

import { env, envBigInt, envNumber } from "../shared/config.js";
import { json } from "../shared/http.js";
import { installProcessHandlers, safeError, startDeadManPing } from "../shared/process.js";
import { createPythPoster } from "../shared/pyth-poster.js";
import { connect, createSender, loadKeypair } from "../shared/solana.js";
import { marketPriceFeed } from "../prices/hermes.js";
import { createHarvester } from "./harvester.js";
import { createLiquidator } from "./liquidator.js";
import { createNftMinter, umiFor } from "./nft.js";
import { createRewards } from "./rewards.js";
import { createSessionSweeper } from "./sessions.js";
import { createSizeCapper } from "./sizecap.js";

export async function startKeepers() {
  const conn = connect();
  const { signer: keeper, secret } = await loadKeypair("KEEPER_KEYPAIR");
  const send = createSender(conn, keeper);
  const log = (task: string) => (m: string) => console.log(`[${task}] ${m}`);
  const shard = envNumber("PYTH_SHARD_ID", 0);

  let liquidator: ReturnType<typeof createLiquidator> | undefined;
  const feed = marketPriceFeed({ onStatus: log("hermes"), onUpdate: (u) => liquidator?.onPrice(u) });
  const poster = createPythPoster({ rpc: conn.rpc, rpcUrl: conn.rpcUrl, secret, shard, prices: feed.store, log: log("pyth") });
  liquidator = createLiquidator({ conn, keeper, send, poster, shard, perTx: envNumber("LIQUIDATIONS_PER_TX", 4), resyncMs: envNumber("LIQUIDATOR_RESYNC_MS", 30_000), log: log("liquidator") });
  await liquidator.start();

  const tasks = {
    sessions: createSessionSweeper({ conn, send, perTx: envNumber("SESSION_CLOSES_PER_TX", 4), log: log("sessions") }),
    harvester: createHarvester({ conn, send, maxEntries: envNumber("HARVEST_MAX_ENTRIES", 6), minPay: envBigInt("HARVEST_MIN_PAY", 1_000_000n), log: log("harvest") }),
    sizecap: createSizeCapper({
      conn,
      keeper,
      send,
      floor: envBigInt("SIZE_CAP_FLOOR", 25_000_000_000n),
      multiple: envNumber("SIZE_CAP_POOL_MULTIPLE", 3),
      minChangeBps: envNumber("SIZE_CAP_MIN_CHANGE_BPS", 1000),
      log: log("size-cap"),
    }),
    rewards: createRewards({
      conn,
      distributor: keeper,
      send,
      indexerUrl: env("INDEXER_URL", "http://127.0.0.1:8096").replace(/\/$/, ""),
      batch: envNumber("REWARDS_BATCH", 10),
      minPush: envBigInt("REWARDS_MIN_PUSH", 10_000_000n),
      pushEveryMs: envNumber("REWARDS_PUSH_EVERY_HOURS", 24) * 3_600_000,
      log: log("rewards"),
    }),
    ...(process.env.NFT_COLLECTION
      ? {
          nft: createNftMinter({
            conn,
            umi: umiFor(conn.rpcUrl, secret),
            collection: env("NFT_COLLECTION"),
            publicUrl: env("PUBLIC_API_URL").replace(/\/$/, ""),
            maxPerTick: envNumber("NFT_MAX_PER_TICK", 5),
            log: log("nft"),
          }),
        }
      : {}),
  };

  // Each task at its own pace, all on one loop so the wallet sends one transaction at a time.
  const every: Record<string, number> = { sessions: 10 * 60_000, harvester: 15_000, sizecap: envNumber("SIZE_CAP_EVERY_MINUTES", 10) * 60_000, rewards: 60_000, nft: 15_000 };
  const lastRun: Record<string, number> = {};
  const errors: Record<string, string | null> = {};
  let loopAt = Date.now();
  let running = true;
  void (async () => {
    while (running) {
      loopAt = Date.now();
      for (const [name, task] of Object.entries(tasks)) {
        if (Date.now() - (lastRun[name] ?? 0) < (every[name] ?? 60_000)) continue;
        lastRun[name] = Date.now();
        await task.tick().then(
          () => (errors[name] = null),
          (e: unknown) => console.error(`[${name}] ${(errors[name] = safeError(e))}`),
        );
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
  })();

  const health = () => {
    const alive = Date.now() - loopAt < 120_000;
    return { ok: alive, keeper: keeper.address, liquidator: liquidator.status(), tasks: Object.fromEntries(Object.entries(tasks).map(([n, t]) => [n, { ...t.status(), lastError: errors[n] ?? null }])) };
  };
  const server = createServer((req, res) => {
    if (req.url !== "/health") return json(res, 404, { code: "NotFound", message: "not found" });
    const h = health();
    json(res, h.ok ? 200 : 503, h);
  });
  server.listen(envNumber("KEEPERS_PORT", 8092), process.env.HOST ?? "127.0.0.1", () => console.log(`[keepers] ${keeper.address}`));
  startDeadManPing("keepers", () => health().ok);
  installProcessHandlers("keepers", async () => {
    running = false;
    liquidator.stop();
    server.close();
    await feed.stop();
  });
}
