/**
 * Liquidator. Keeps every open `Position` in memory (full read at start and every `resyncMs`, live changes from a
 * program subscription), and on each Hermes print checks that market. Candidates found with the Hermes price are
 * confirmed against the on-chain price account after refreshing it (forward-only markets need the freshest print, and
 * one newer than every candidate's open), then liquidated `perTx` at a time. Anyone can call `liquidate`; the rent of
 * each position goes back to whoever paid it.
 */
import { getBase58Decoder, type Address, type KeyPairSigner } from "@solana/kit";
import { findUserAccountPda, getLiquidateInstruction, getPositionDecoder, POSITION_DISCRIMINATOR, type Position } from "@tradrbot/solana-client";

import { marketInfo, programId } from "../shared/config.js";
import { pythToWad } from "../shared/math.js";
import { safeError } from "../shared/process.js";
import type { PricePoster } from "../shared/price-poster.js";
import { priceFeedAccount } from "../shared/pyth.js";
import { allMarkets, allPositions, configAddress, type Connection, type Sender } from "../shared/solana.js";
import type { PriceUpdate } from "../prices/store.js";
import { liquidatable, type BookPosition, type MarketState } from "./decide.js";

type TrackedMarket = { address: Address; id: number; feedId: string; priceAccount: Address; state: MarketState };

const toBook = (address: Address, p: Position): BookPosition => ({
  address,
  id: p.id,
  owner: p.owner,
  isLong: p.isLong,
  leverage: p.leverage,
  entryPrice: p.entryPrice,
  liqBufferBps: p.liqBufferBps,
  openedAt: p.openedAt,
});

export function createLiquidator(o: { conn: Connection; keeper: KeyPairSigner; send: Sender; poster: PricePoster; shard: number; perTx: number; resyncMs: number; log: (m: string) => void }) {
  const positions = new Map<Address, { market: number; rentPayer: Address; book: BookPosition }>();
  const markets = new Map<number, TrackedMarket>();
  const busy = new Set<number>(); // markets with a check in flight
  const inflight = new Set<Address>();
  let liquidated = 0;
  let lastError: string | undefined;
  let syncedAt = 0;
  const controller = new AbortController();

  async function resync() {
    const [ms, ps] = await Promise.all([allMarkets(o.conn.rpc), allPositions(o.conn.rpc)]);
    for (const m of ms) {
      const feedId = Buffer.from(m.data.feedId).toString("hex");
      const state = { liqBufferBps: m.data.config.liqBufferBps, maxConfBps: m.data.config.maxConfBps, retired: m.data.retired, frozenPrice: m.data.frozenPrice, lastPublishTime: m.data.lastPublishTime };
      markets.set(m.data.id, { address: m.address, id: m.data.id, feedId, priceAccount: await priceFeedAccount(feedId, o.shard), state });
    }
    positions.clear();
    for (const p of ps) positions.set(p.address, { market: p.data.market, rentPayer: p.data.rentPayer, book: toBook(p.address, p.data) });
    syncedAt = Date.now();
  }

  /** Live opens and closes between full reads. A closed position shows up with no data. */
  async function subscribe() {
    const filters = [{ memcmp: { offset: 0n, bytes: getBase58Decoder().decode(POSITION_DISCRIMINATOR) as never, encoding: "base58" as const } }];
    const stream = await o.conn.subscriptions
      .programNotifications(programId(), { encoding: "base64", commitment: "confirmed", filters })
      .subscribe({ abortSignal: controller.signal });
    for await (const n of stream) {
      const data = Buffer.from(n.value.account.data[0], "base64");
      if (n.value.account.lamports === 0n || data.length === 0) positions.delete(n.value.pubkey);
      else {
        const p = getPositionDecoder().decode(data);
        positions.set(n.value.pubkey, { market: p.market, rentPayer: p.rentPayer, book: toBook(n.value.pubkey, p) });
      }
    }
  }

  async function check(m: TrackedMarket, u: PriceUpdate) {
    const book = [...positions.values()].filter((p) => p.market === m.id && !inflight.has(p.book.address as Address)).map((p) => p.book);
    const hermes = { price: pythToWad(u.price, u.expo), conf: pythToWad(u.conf, u.expo), publishTime: BigInt(u.publishTime) };
    let found = liquidatable(book, m.state, hermes);
    if (!found.length) return;
    if (!m.state.retired) {
      const newestOpen = found.reduce((t, p) => (p.openedAt > t ? p.openedAt : t), m.state.lastPublishTime);
      const onchain = await o.poster(m.feedId, m.priceAccount, newestOpen, { latest: true });
      found = liquidatable(found, m.state, { price: pythToWad(onchain.price, onchain.expo), conf: pythToWad(onchain.conf, onchain.expo), publishTime: onchain.publishTime });
    }
    const config = await configAddress();
    const ixOf = async (p: BookPosition) =>
      getLiquidateInstruction({
        keeper: o.keeper,
        config,
        market: m.address,
        userAccount: (await findUserAccountPda({ owner: p.owner as Address }, { programAddress: programId() }))[0],
        position: p.address as Address,
        rentPayer: positions.get(p.address as Address)?.rentPayer ?? o.keeper.address,
        priceUpdate: m.priceAccount,
      });
    for (let i = 0; i < found.length; i += o.perTx) {
      const batch = found.slice(i, i + o.perTx);
      batch.forEach((p) => inflight.add(p.address as Address));
      try {
        await sendBatch(batch, ixOf, m);
      } finally {
        batch.forEach((p) => inflight.delete(p.address as Address));
      }
    }
  }

  async function sendBatch(batch: BookPosition[], ixOf: (p: BookPosition) => Promise<ReturnType<typeof getLiquidateInstruction>>, m: TrackedMarket) {
    try {
      const sig = await o.send(await Promise.all(batch.map(ixOf)), { computeUnits: 60_000 * batch.length + 20_000 });
      for (const p of batch) positions.delete(p.address as Address);
      liquidated += batch.length;
      o.log(`liquidated ${batch.map((p) => `#${p.id}`).join(", ")} on ${marketInfo(m.id)?.name ?? m.id} · ${sig}`);
    } catch (e) {
      // One bad position fails the whole transaction: retry one by one.
      if (batch.length === 1) throw e;
      for (const p of batch) await sendBatch([p], ixOf, m).catch((err) => o.log(`#${p.id}: ${safeError(err)}`));
    }
  }

  return {
    async start() {
      await resync();
      void subscribe().catch((e) => o.log(`subscription ended: ${safeError(e)}`));
      setInterval(() => void resync().catch((e) => o.log(`resync: ${safeError(e)}`)), o.resyncMs).unref();
    },
    stop: () => controller.abort(),
    /** Called with every Hermes print. */
    onPrice(u: PriceUpdate) {
      const m = [...markets.values()].find((x) => x.feedId === u.feedId);
      if (!m || busy.has(m.id)) return;
      busy.add(m.id);
      check(m, u)
        .then(() => (lastError = undefined))
        .catch((e) => o.log(`market ${m.id}: ${(lastError = safeError(e))}`))
        .finally(() => busy.delete(m.id));
    },
    status: () => ({ positions: positions.size, markets: markets.size, liquidated, lastError: lastError ?? null, syncedAt: new Date(syncedAt).toISOString() }),
  };
}
