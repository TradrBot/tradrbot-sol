import { createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getAddressEncoder, getBase64Decoder, getBase64Encoder, getProgramDerivedAddress, getU64Encoder, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { findConfigPda, findMarketPda, getPositionEncoder, getUserAccountEncoder, TRADRBOT_SOLANA_PROGRAM_ADDRESS } from "@tradrbot/solana-client";
import { beforeAll, describe, expect, it } from "vitest";

import { createTrader } from "../src/indexer/runner/trade.js";
import { checkTransaction, DEFAULT_LIMITS, type PolicyContext } from "../src/relayer/policy.js";
import { eventAuthority } from "../src/shared/events.js";
import type { Rpc } from "../src/shared/solana.js";

/**
 * The hosted agent's trade path, end to end without a chain: the trader builds and signs the transaction exactly as it
 * will reach the relayer, and the relayer's policy must accept it (fee payer, executor, session key, accounts).
 */
const PROGRAM = TRADRBOT_SOLANA_PROGRAM_ADDRESS;
const seed = new Uint8Array(32).fill(7);
let relayer: Address;
let wallet: Address;
let priceAccount: Address;
let ctx: PolicyContext;
let posted: string[] = [];
let positionAddr: Address;

const send = <T>(v: T) => ({ send: async () => v });
const account = (data: ReadonlyUint8Array) => ({ value: { data: [getBase64Decoder().decode(data), "base64"], executable: false, lamports: 1_000_000n, owner: PROGRAM, space: BigInt(data.length) } });

beforeAll(async () => {
  [relayer, wallet, priceAccount] = (await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))).map((k) => k.address) as [Address, Address, Address];
  ctx = {
    relayer,
    programId: PROGRAM,
    config: (await findConfigPda())[0],
    eventAuthority: await eventAuthority(),
    collateralMint: relayer,
    vault: relayer,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    priceAccountOf: () => priceAccount,
    limits: DEFAULT_LIMITS,
  };
  [positionAddr] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ["position", getAddressEncoder().encode(wallet), getU64Encoder().encode(3n)] });
});

function fakes() {
  posted = [];
  const userAccount = getUserAccountEncoder().encode({ owner: wallet, balance: 100_000_000n, queued: 0n, activated: true, sessionEpoch: 0n, rewardedRound: 0n, positionNonce: 3n, bump: 255 });
  const position = getPositionEncoder().encode({
    id: 42n, nonce: 3n, owner: wallet, market: 0, isLong: true, leverage: 100, openedAt: 1n, margin: 10_000_000n, entryPrice: 60_000n * 10n ** 18n, liqBufferBps: 5, agent: true, rentPayer: relayer, bump: 255,
  } as never);
  const rpc = {
    getLatestBlockhash: () => send({ context: { slot: 9n }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }),
    getBlockTime: () => send(1_700_000_100n),
    getAccountInfo: (a: Address) => send(a === positionAddr ? account(position) : account(userAccount)),
  } as unknown as Rpc;
  const http = (async (url: string, init?: RequestInit) => {
    const body = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.endsWith("/config")) return body({ programId: PROGRAM, relayer, markets: [{ id: 0, symbol: "BTC/USD", listed: true, priceAccount, maxLeverage: 1000, minMargin: "1000000", minNotional: "0", maxNotional: "0" }] });
    if (url.endsWith("/prices")) return body([{ market: 0, name: "BTC/USD", price: "6000000000000", expo: -8, usd: 60_000 }]);
    if (url.endsWith("/tx")) {
      posted.push(JSON.parse(String(init?.body)).tx);
      return body({ signature: "sig", status: "confirmed", positionId: "42", price: (60_000n * 10n ** 18n).toString() });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  return createTrader({ relayer: "http://relayer", api: "http://api", prices: "http://prices" }, rpc, http);
}

describe("hosted agent trade path", () => {
  it("an open signed by the agent's session key passes the relayer policy", async () => {
    const trader = fakes();
    const r = await trader.open(seed, wallet, { marketId: 0, isLong: true, marginUsdg: 10, leverage: 100 });
    expect(r).toMatchObject({ positionId: "42", price: 60_000, tx: "sig" });
    const v = await checkTransaction(Uint8Array.from(getBase64Encoder().encode(posted[0]!)), ctx);
    const key = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
    expect(v.signers).toEqual([key]);
    expect(v.trade).toMatchObject({ kind: "open", user: wallet, authority: key, isLong: true, notional: 1_000_000_000n, signedAt: 1_700_000_098n, priceAccount });
    // Slippage-bounded: never worse than the quote by more than 0.5 %.
    expect(v.trade!.priceLimit).toBe((60_000n * 10n ** 18n * 10_050n) / 10_000n);
  });

  it("a close passes too, with the position's two queue slots", async () => {
    const trader = fakes();
    await trader.close(seed, { address: positionAddr, instrumentId: 0, side: "long" });
    const v = await checkTransaction(Uint8Array.from(getBase64Encoder().encode(posted[0]!)), ctx);
    expect(v.trade).toMatchObject({ kind: "close", position: positionAddr, market: (await findMarketPda({ id: 0 }))[0] });
    expect(v.rentSizes).toHaveLength(2);
  });
});

