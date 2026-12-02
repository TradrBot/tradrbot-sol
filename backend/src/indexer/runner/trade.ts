/**
 * What a hosted agent can do on TradrBot, the same way the app does it: read markets and its account, and open or
 * close positions with a transaction signed by its session key, fee payer the relayer, sent through `POST /tx`
 * (gasless, checked by the relayer's policy like any client's).
 */
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getU64Encoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction } from "@solana-program/compute-budget";
import {
  fetchPosition,
  fetchUserAccount,
  findConfigPda,
  findMarketPda,
  findSessionPda,
  findUserAccountPda,
  getClosePositionInstruction,
  getOpenPositionInstruction,
} from "@tradrbot/solana-client";

import type { Rpc } from "../../shared/solana.js";

export type Urls = { relayer: string; api: string; prices: string };
type Quote = { market: number; name: string; price: string; expo: number; usd: number };
export type RelayerMarket = { id: number; symbol: string; listed: boolean; priceAccount: string; maxLeverage: number; minMargin: string; minNotional: string; maxNotional: string };
export type RelayerConfig = { programId: string; relayer: string; markets: RelayerMarket[] };
export type ApiPosition = { id: string; address: string; instrumentId: number; market: string; side: string; margin: string; leverage: number; entryPrice: string; markPrice: string | null; liquidationPrice: string | null; pnl: string | null; openedAt: number; signer: string | null };

/** The fill must not be worse than the quote by more than `slippageBps` (WAD price limit). */
export function priceLimit(q: { price: string; expo: number }, buying: boolean, slippageBps = 50) {
  const exponent = 18 + Number(q.expo);
  const wad = exponent >= 0 ? BigInt(q.price) * 10n ** BigInt(exponent) : BigInt(q.price) / 10n ** BigInt(-exponent);
  return buying ? (wad * BigInt(10_000 + slippageBps)) / 10_000n : (wad * BigInt(10_000 - slippageBps)) / 10_000n;
}

const SIGNED_AT_MARGIN = 2n; // the program refuses a signed_at ahead of the chain clock
const COMPUTE_UNITS = 200_000;

export function createTrader(urls: Urls, rpc: Rpc, http: typeof fetch = fetch) {
  async function request<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await http(url, { ...init, signal: AbortSignal.timeout(90_000) });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw Object.assign(new Error(String(body.message ?? `HTTP ${res.status}`)), { code: body.code });
    return body as T;
  }
  let config: { at: number; v: RelayerConfig } | undefined;
  const loadConfig = async () => {
    if (!config || Date.now() - config.at > 5 * 60_000) config = { at: Date.now(), v: await request<RelayerConfig>(`${urls.relayer}/config`) };
    return config.v;
  };
  const quotes = async () => new Map((await request<Quote[]>(`${urls.prices}/prices`)).map((q) => [Number(q.market), q]));

  /** Signs with the session key, leaves the relayer's slot for it, and sends through the relayer. */
  async function submit(c: RelayerConfig, build: (relayer: TransactionSigner, signedAt: bigint) => Promise<Instruction>) {
    const relayer = createNoopSigner(address(c.relayer));
    const { value: blockhash, context } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const chainNow = BigInt((await rpc.getBlockTime(context.slot).send()) ?? Math.floor(Date.now() / 1000));
    const ix = await build(relayer, chainNow - SIGNED_AT_MARGIN);
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(relayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      // The relayer requires an explicit compute budget (it pays the fee).
      (m) => appendTransactionMessageInstructions([getSetComputeUnitLimitInstruction({ units: COMPUTE_UNITS }), ix], m),
    );
    const tx = await partiallySignTransactionMessageWithSigners(message);
    const res = await request<{ signature: string; status: string; positionId?: string; price?: string; error?: { code: string; message: string } }>(`${urls.relayer}/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx: getBase64EncodedWireTransaction(tx) }),
    });
    if (res.status !== "confirmed") throw Object.assign(new Error(res.error?.message ?? "transaction failed"), { code: res.error?.code });
    return res;
  }

  const programOf = (c: RelayerConfig) => ({ programAddress: address(c.programId) });
  const u64 = getU64Encoder();

  return {
    loadConfig,
    quotes,
    async account(wallet: string) {
      const [acc, positions] = await Promise.all([request<{ balance: string }>(`${urls.api}/api/account/${wallet}`), request<ApiPosition[]>(`${urls.api}/api/positions/${wallet}`)]);
      return { availableUsdg: Number(acc.balance), positions };
    },

    async open(seed: Uint8Array, wallet: Address, o: { marketId: number; isLong: boolean; marginUsdg: number; leverage: number }) {
      const [c, q, authority] = await Promise.all([loadConfig(), quotes().then((m) => m.get(o.marketId)), createKeyPairSignerFromPrivateKeyBytes(seed)]);
      const market = c.markets.find((m) => m.id === o.marketId && m.listed);
      if (!market || !q) throw Object.assign(new Error("market not tradable or no live price"), { code: "NO_PRICE" });
      const opts = programOf(c);
      const [userAccount] = await findUserAccountPda({ owner: wallet }, opts);
      const { data: user } = await fetchUserAccount(rpc, userAccount, { commitment: "confirmed" });
      const [position] = await getProgramDerivedAddress({ ...opts, seeds: ["position", getAddressEncoder().encode(wallet), u64.encode(user.positionNonce)] });
      const done = await submit(c, async (executor, signedAt) =>
        getOpenPositionInstruction(
          {
            executor,
            authority,
            config: (await findConfigPda(opts))[0],
            market: (await findMarketPda({ id: o.marketId }, opts))[0],
            userAccount,
            session: (await findSessionPda({ user: wallet, key: authority.address }, opts))[0],
            position,
            priceUpdate: address(market.priceAccount),
            user: wallet,
            isLong: o.isLong,
            margin: BigInt(Math.round(o.marginUsdg * 1e6)),
            leverage: o.leverage,
            priceLimit: priceLimit(q, o.isLong),
            signedAt,
          },
          opts,
        ),
      );
      return { positionId: done.positionId ?? null, price: done.price ? Number(BigInt(done.price)) / 1e18 : q.usd, tx: done.signature };
    },

    async close(seed: Uint8Array, p: { address: string; instrumentId: number; side: string }) {
      const [c, q, authority] = await Promise.all([loadConfig(), quotes().then((m) => m.get(p.instrumentId)), createKeyPairSignerFromPrivateKeyBytes(seed)]);
      const market = c.markets.find((m) => m.id === p.instrumentId);
      if (!market || !q) throw Object.assign(new Error("no live price"), { code: "NO_PRICE" });
      const opts = programOf(c);
      const { data: pos } = await fetchPosition(rpc, address(p.address), { commitment: "confirmed" });
      // The position's two queue slots, used only if the pool can't pay the win in full.
      const slots = await Promise.all([0, 1].map(async (k) => (await getProgramDerivedAddress({ ...opts, seeds: ["queue", u64.encode(pos.id), Uint8Array.of(k)] }))[0]));
      const done = await submit(c, async (executor, signedAt) => {
        const ix = getClosePositionInstruction(
          {
            executor,
            authority,
            config: (await findConfigPda(opts))[0],
            market: (await findMarketPda({ id: pos.market }, opts))[0],
            userAccount: (await findUserAccountPda({ owner: pos.owner }, opts))[0],
            session: (await findSessionPda({ user: pos.owner, key: authority.address }, opts))[0],
            position: address(p.address),
            rentPayer: pos.rentPayer,
            priceUpdate: address(market.priceAccount),
            priceLimit: priceLimit(q, !pos.isLong),
            signedAt,
          },
          opts,
        );
        return { ...ix, accounts: [...ix.accounts, ...slots.map((slot) => ({ address: slot, role: AccountRole.WRITABLE }))] };
      });
      return { price: done.price ? Number(BigInt(done.price)) / 1e18 : q.usd, tx: done.signature };
    },

    /** Price change over the last 15 min, 1 h and 24 h, from the price service's candles. */
    async changes(marketId: number) {
      const now = Math.floor(Date.now() / 1000);
      const [m1, h1] = await Promise.all([
        request<{ candles: { t: number; c: number }[] }>(`${urls.prices}/history?market=${marketId}&interval=1m&from=${now - 3700}`),
        request<{ candles: { t: number; c: number }[] }>(`${urls.prices}/history?market=${marketId}&interval=1h&from=${now - 90_000}`),
      ]);
      const last = m1.candles.at(-1)?.c;
      const at = (list: { t: number; c: number }[], t: number) => list.find((x) => x.t >= t)?.c;
      const pct = (a?: number, b?: number) => (a && b ? Number((((a - b) / b) * 100).toFixed(2)) : null);
      return { change15m: pct(last, at(m1.candles, now - 900)), change1h: pct(last, at(m1.candles, now - 3600)), change24h: pct(last, at(h1.candles, now - 86_400)) };
    },
  };
}
export type Trader = ReturnType<typeof createTrader>;
