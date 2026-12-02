/**
 * The fair oracle's ed25519 key and the exact bytes the program verifies (`oracle::signed_price_message`):
 *   "TRADRBOT_PRICE_V1" | program id (32) | feed id (32) | price i64 | conf u64 | expo i32 | publish_time i64
 * all little-endian, 109 bytes. Each cluster gets its own key (devnet and mainnet share the program id).
 */
import { readFileSync } from "node:fs";

import { createKeyPairFromBytes, getAddressEncoder, getAddressFromPublicKey, signBytes, type Address } from "@solana/kit";

export const PRICE_MESSAGE_TAG = new TextEncoder().encode("TRADRBOT_PRICE_V1");
export const MESSAGE_LENGTH = PRICE_MESSAGE_TAG.length + 32 + 32 + 8 + 8 + 4 + 8;
export const EXPO = -8;

export type PriceMessage = { feedId: string; price: bigint; conf: bigint; expo: number; publishTime: bigint };

export function signedPriceMessage(programId: Address, m: PriceMessage): Uint8Array {
  const out = new Uint8Array(MESSAGE_LENGTH);
  const view = new DataView(out.buffer);
  let at = 0;
  out.set(PRICE_MESSAGE_TAG, at);
  at += PRICE_MESSAGE_TAG.length;
  out.set(getAddressEncoder().encode(programId), at);
  at += 32;
  const feed = Buffer.from(m.feedId, "hex");
  if (feed.length !== 32) throw new Error(`feed id must be 32 bytes hex: ${m.feedId}`);
  out.set(feed, at);
  at += 32;
  view.setBigInt64(at, m.price, true);
  view.setBigUint64(at + 8, m.conf, true);
  view.setInt32(at + 16, m.expo, true);
  view.setBigInt64(at + 20, m.publishTime, true);
  return out;
}

/** Pyth-style integers (expo -8) from a USD price and a confidence in bps. */
export function quantizePrice(usd: number, confBps: number) {
  const priceE8 = BigInt(Math.max(1, Math.round(usd * 1e8)));
  const confE8 = BigInt(Math.max(0, Math.round((usd * confBps * 1e8) / 10_000)));
  return { priceE8, confE8, expo: EXPO };
}

export type OracleSigner = { address: Address; sign: (message: Uint8Array) => Promise<Uint8Array> };

/** From a Solana CLI keypair file (64-byte JSON array). It only signs: it never needs SOL. */
export async function loadOracleSigner(path: string): Promise<OracleSigner> {
  const bytes = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]);
  if (bytes.length !== 64) throw new Error("ORACLE_SIGNER_KEYPAIR: not a 64-byte keypair file");
  const pair = await createKeyPairFromBytes(bytes);
  return { address: await getAddressFromPublicKey(pair.publicKey), sign: async (m) => new Uint8Array(await signBytes(pair.privateKey, m)) };
}
