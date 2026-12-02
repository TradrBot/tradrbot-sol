/**
 * The price accounts the program reads: Pyth push-oracle feeds (`PriceUpdateV2`, owner = Pyth receiver) or, with
 * ORACLE=fair, the program's own `SignedPrice` PDAs written by `post_price` with the fair oracle's signature.
 */
import {
  address,
  getI32Decoder,
  getI64Decoder,
  getProgramDerivedAddress,
  getU16Encoder,
  getU64Decoder,
  getU8Decoder,
  type Address,
} from "@solana/kit";

import { SIGNED_PRICE_DISCRIMINATOR, getSignedPriceDecoder } from "@tradrbot/solana-client";

import { oracleMode, programId } from "./config.js";
import type { Rpc } from "./solana.js";

const PYTH_RECEIVER = address("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const PUSH_ORACLE = address("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const PRICE_UPDATE_V2 = Uint8Array.from([34, 241, 35, 99, 157, 126, 244, 205]);

/** The fair oracle's account for a feed: PDA ["price", feed id] of the program. */
export async function signedPriceAccount(feedId: string): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId(), seeds: [Buffer.from("price"), Buffer.from(feedId, "hex")] });
  return pda;
}

/** The canonical price account for a feed (what the app puts in trades as `price_update`): the fair oracle's PDA, or
 * the push-oracle feed account for (shard, feed) with ORACLE=pyth. */
export async function priceFeedAccount(feedId: string, shard: number): Promise<Address> {
  if (oracleMode() === "fair") return signedPriceAccount(feedId);
  const [pda] = await getProgramDerivedAddress({ programAddress: PUSH_ORACLE, seeds: [getU16Encoder().encode(shard), Buffer.from(feedId, "hex")] });
  return pda;
}

export type OnchainPrice = { feedId: string; price: bigint; conf: bigint; expo: number; publishTime: bigint };

/** Same checks as the program's `oracle::parse_price`: receiver-owned, PriceUpdateV2, fully verified, price > 0; or a
 * program-owned SignedPrice (whether its signer is still the configured one is the program's check). */
export function parsePriceUpdate(data: Uint8Array, owner: Address): OnchainPrice | undefined {
  if (owner === programId()) {
    if (data.length < 8 || !SIGNED_PRICE_DISCRIMINATOR.every((b, i) => data[i] === b)) return undefined;
    const s = getSignedPriceDecoder().decode(data);
    if (s.price <= 0n) return undefined;
    return { feedId: Buffer.from(s.feedId).toString("hex"), price: s.price, conf: s.conf, expo: s.expo, publishTime: s.publishTime };
  }
  if (owner !== PYTH_RECEIVER || data.length < 41 || !PRICE_UPDATE_V2.every((b, i) => data[i] === b)) return undefined;
  // 8 discriminator | 32 write authority | verification level (1 = Full; Partial has an extra byte and is refused)
  if (getU8Decoder().decode(data, 40) !== 1) return undefined;
  let at = 41;
  const feedId = Buffer.from(data.subarray(at, at + 32)).toString("hex");
  at += 32;
  const price = getI64Decoder().decode(data, at);
  const conf = getU64Decoder().decode(data, at + 8);
  const expo = getI32Decoder().decode(data, at + 16);
  const publishTime = getI64Decoder().decode(data, at + 20);
  if (price <= 0n) return undefined;
  return { feedId, price, conf, expo, publishTime };
}

export async function readPrice(rpc: Rpc, account: Address): Promise<OnchainPrice | undefined> {
  const { value } = await rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
  return value ? parsePriceUpdate(Buffer.from(value.data[0], "base64"), value.owner) : undefined;
}
