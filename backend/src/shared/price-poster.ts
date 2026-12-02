/**
 * Keeps a market's price account at or after a given publish time, posting the freshest print when it isn't: with
 * ORACLE=fair, `post_price` behind the Ed25519 precompile with the fair oracle's signature; with ORACLE=pyth, a
 * Hermes update through Pyth's receiver (pyth-poster.ts). Same contract for both, so relayer and liquidator don't care.
 */
import { createKeyPairSignerFromBytes, getAddressEncoder, type Address, type Instruction } from "@solana/kit";
import { getPostPriceInstructionAsync } from "@tradrbot/solana-client";

import type { PriceStore, PriceUpdate } from "../prices/store.js";
import { oracleMode, programId } from "./config.js";
import { safeError, sleep } from "./process.js";
import { readPrice, signedPriceAccount, type OnchainPrice } from "./pyth.js";
import { createSender, readConfig, type Connection } from "./solana.js";
import { MESSAGE_LENGTH, signedPriceMessage } from "../fair-oracle/signer.js";

export type PricePoster = (feedId: string, account: Address, minPublishTime: bigint, o?: { latest?: boolean; timeoutMs?: number }) => Promise<OnchainPrice>;

const DEFAULT_PUBKEY = "11111111111111111111111111111111" as Address;
const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111" as Address;

/** The precompile instruction verifying one signature, with key, signature and message in its own data (the program
 * refuses offsets into other instructions). */
export function ed25519Instruction(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Instruction {
  if (publicKey.length !== 32 || signature.length !== 64) throw new Error("bad ed25519 key or signature length");
  const keyOff = 16;
  const sigOff = keyOff + 32;
  const msgOff = sigOff + 64;
  const data = new Uint8Array(msgOff + message.length);
  const view = new DataView(data.buffer);
  data[0] = 1; // one signature
  [sigOff, 0xffff, keyOff, 0xffff, msgOff, message.length, 0xffff].forEach((v, i) => view.setUint16(2 + 2 * i, v, true));
  data.set(publicKey, keyOff);
  data.set(signature, sigOff);
  data.set(message, msgOff);
  return { programAddress: ED25519_PROGRAM, data };
}

/** The two instructions that post a fair-oracle price: verify, then write the feed's SignedPrice PDA. */
export async function postPriceInstructions(payer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>, signerKey: Uint8Array, u: PriceUpdate): Promise<Instruction[]> {
  const signature = Buffer.from(u.updateData[0] ?? "", "base64");
  const m = { feedId: u.feedId, price: u.price, conf: u.conf, expo: u.expo, publishTime: BigInt(u.publishTime) };
  const message = signedPriceMessage(programId(), m);
  if (message.length !== MESSAGE_LENGTH) throw new Error("bad price message");
  const post = await getPostPriceInstructionAsync({ payer, signedPrice: await signedPriceAccount(u.feedId), feedId: Buffer.from(u.feedId, "hex"), price: m.price, conf: m.conf, expo: m.expo, publishTime: m.publishTime });
  return [ed25519Instruction(signerKey, signature, message), post];
}

export async function createPricePoster(o: { conn: Connection; secret: Uint8Array; shard: number; prices: PriceStore; log: (m: string) => void }): Promise<PricePoster> {
  if (oracleMode() === "pyth") {
    const { createPythPoster } = await import("./pyth-poster.js");
    return createPythPoster({ rpc: o.conn.rpc, rpcUrl: o.conn.rpcUrl, secret: o.secret, shard: o.shard, prices: o.prices, log: o.log });
  }
  const payer = await createKeyPairSignerFromBytes(o.secret);
  const send = createSender(o.conn, payer);
  const inflight = new Map<string, Promise<void>>();
  // The key the program checks (config.oracle_signer), read from chain: re-read after a failure, in case it rotated.
  let signerKey: Uint8Array | undefined;
  const oracleSigner = async () => {
    if (signerKey) return signerKey;
    const { oracleSigner: key } = await readConfig(o.conn.rpc);
    if (key === DEFAULT_PUBKEY) throw new Error("the program has no oracle signer set (set_role OracleSigner)");
    signerKey = Uint8Array.from(getAddressEncoder().encode(key));
    return signerKey;
  };

  async function post(feedId: string, minPublishTime: bigint, deadline: number) {
    let update = o.prices.latest(feedId);
    while (!update || BigInt(update.publishTime) < minPublishTime) {
      if (Date.now() > deadline) throw new Error(`no fair-oracle price for ${feedId} at or after ${minPublishTime}`);
      await sleep(100);
      update = o.prices.latest(feedId);
    }
    await send(await postPriceInstructions(payer, await oracleSigner(), update));
    o.log(`posted ${feedId.slice(0, 8)} @ ${update.publishTime}`);
  }

  return async function ensureFresh(feedId, account, minPublishTime, o2 = {}) {
    const deadline = Date.now() + (o2.timeoutMs ?? 15_000);
    const latest = o2.latest ? BigInt(o.prices.latest(feedId)?.publishTime ?? 0) : 0n;
    const min = latest > minPublishTime ? latest : minPublishTime;
    for (;;) {
      const current = await readPrice(o.conn.rpc, account);
      if (current && current.feedId === feedId && current.publishTime >= min) return current;
      if (Date.now() > deadline) throw new Error(`price account ${account} not refreshed in time`);
      let job = inflight.get(feedId);
      if (!job) {
        job = post(feedId, min, deadline).finally(() => inflight.delete(feedId));
        inflight.set(feedId, job);
      }
      await job.catch(async (e) => {
        signerKey = undefined; // the oracle may have rotated its key
        o.log(`post ${feedId.slice(0, 8)} failed: ${safeError(e)}`);
        await sleep(500);
      });
    }
  };
}
