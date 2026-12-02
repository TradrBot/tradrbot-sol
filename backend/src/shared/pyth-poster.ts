/**
 * Advances a market's push-oracle feed account with a fresh Hermes update when the program needs a print newer than
 * some time (`signed_at` for trades, the position's open for liquidations, the market's forward-only mark). Posting
 * goes through Pyth's receiver SDK (web3.js v1 + Anchor 0.29), kept inside this file. Its ESM build doesn't load under
 * Node, so the CommonJS build is required.
 */
import { createRequire } from "node:module";

import type { AnchorProvider as AnchorProviderType, Wallet } from "@coral-xyz/anchor";
import type { PythSolanaReceiver as Receiver } from "@pythnetwork/pyth-solana-receiver";
import type { Address } from "@solana/kit";
import { Connection as Web3Connection, Keypair, type Transaction, type VersionedTransaction } from "@solana/web3.js";

import type { PriceStore } from "../prices/store.js";
import { safeError, sleep } from "./process.js";
import { readPrice, type OnchainPrice } from "./pyth.js";
import type { Rpc } from "./solana.js";

const require = createRequire(import.meta.url);
const { PythSolanaReceiver } = require("@pythnetwork/pyth-solana-receiver") as { PythSolanaReceiver: typeof Receiver };
const { AnchorProvider } = require("@coral-xyz/anchor") as { AnchorProvider: typeof AnchorProviderType };

export type PythPoster = ReturnType<typeof createPythPoster>;

/**
 * Makes sure the feed account holds a print published at or after `minPublishTime`, posting the freshest Hermes
 * update if it doesn't. One post per feed at a time: concurrent callers wait for it and re-check.
 */
export function createPythPoster(o: { rpc: Rpc; rpcUrl: string; secret: Uint8Array; shard: number; prices: PriceStore; log: (m: string) => void }) {
  const keypair = Keypair.fromSecretKey(o.secret);
  const wallet: Wallet = {
    payer: keypair,
    publicKey: keypair.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
  function sign<T extends Transaction | VersionedTransaction>(tx: T): T {
    if ("version" in tx) tx.sign([keypair]);
    else tx.partialSign(keypair);
    return tx;
  }
  const connection = new Web3Connection(o.rpcUrl, "confirmed");
  const receiver = new PythSolanaReceiver({ connection, wallet });
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  const inflight = new Map<string, Promise<void>>();

  async function post(feedId: string, minPublishTime: bigint, deadline: number) {
    let update = o.prices.latest(feedId);
    while (!update || BigInt(update.publishTime) < minPublishTime) {
      if (Date.now() > deadline) throw new Error(`no Hermes price for ${feedId} at or after ${minPublishTime}`);
      await sleep(100);
      update = o.prices.latest(feedId);
    }
    const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
    await builder.addUpdatePriceFeed(update.updateData, o.shard);
    const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 0 });
    await provider.sendAll(txs, { commitment: "confirmed" });
    o.log(`posted ${feedId.slice(0, 8)} @ ${update.publishTime}`);
  }

  /**
   * `latest`: also bring the account up to the freshest Hermes print we hold (forward-only markets refuse anything
   * older than the last print used, so a stale canonical account would let others get ahead of it).
   */
  return async function ensureFresh(feedId: string, account: Address, minPublishTime: bigint, o2: { latest?: boolean; timeoutMs?: number } = {}): Promise<OnchainPrice> {
    const deadline = Date.now() + (o2.timeoutMs ?? 15_000);
    const hermes = o2.latest ? BigInt(o.prices.latest(feedId)?.publishTime ?? 0) : 0n;
    const min = hermes > minPublishTime ? hermes : minPublishTime;
    for (;;) {
      const current = await readPrice(o.rpc, account);
      if (current && current.feedId === feedId && current.publishTime >= min) return current;
      if (Date.now() > deadline) throw new Error(`price account ${account} not refreshed in time`);
      let job = inflight.get(feedId);
      if (!job) {
        job = post(feedId, min, deadline).finally(() => inflight.delete(feedId));
        inflight.set(feedId, job);
      }
      await job.catch(async (e) => {
        o.log(`post ${feedId.slice(0, 8)} failed: ${safeError(e)}`);
        await sleep(500);
      });
    }
  };
}
