/**
 * One `POST /tx`:
 *   policy (no RPC) → admit the signing wallets (rate, activation, lamport budgets, live sessions) → simulate UNSIGNED
 *   → for a trade that passes or fails only on the price: admit its wallet, check it would fill at the freshest Hermes
 *   print, refresh the market's price account, simulate again → audit what it takes from the relayer → co-sign, send,
 *   confirm.
 * The relayer signs last: nothing it hasn't fully checked ever carries its signature. A bad request never makes it pay
 * for a Pyth post, and a wallet whose posts keep ending in rejections runs out of post budget.
 */
import {
  getBase58Decoder,
  getBase58Encoder,
  getBase64Decoder,
  getTransactionEncoder,
  signBytes,
  type Address,
  type Base64EncodedWireTransaction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import { fetchPosition, TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD, TRADRBOT_SOLANA_ERROR__STALE_PRICE } from "@tradrbot/solana-client";

import { eventsFromTransaction, type JsonTransaction } from "../shared/events.js";
import { customError, describeError } from "../shared/program-errors.js";
import { sleep } from "../shared/process.js";
import type { PricePoster } from "../shared/price-poster.js";
import type { Rpc } from "../shared/solana.js";
import { wouldFill, type MarketLimits } from "./guards.js";
import { auditRelayerSpend, checkTransaction, Rejected, type InnerInstruction, type PolicyContext, type Verdict } from "./policy.js";

const PRICE_ERRORS = new Set<number>([TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD, TRADRBOT_SOLANA_ERROR__STALE_PRICE]);

/** `price`: the fill (entry for an open, exit for a close), WAD. */
export type RelayResult = { signature: Signature; status: "confirmed" | "failed"; positionId?: string; price?: string; error?: { code: string; message: string } };

export type RelayDeps = {
  rpc: Rpc;
  relayer: KeyPairSigner;
  policy: () => PolicyContext;
  eventAuthority: Address;
  poster: PricePoster;
  /** The market's Pyth feed and limits; feed undefined for retired markets (they settle at the frozen price). */
  marketOf: (market: Address) => { feedId?: string; lastPublishTime: bigint; limits: MarketLimits } | undefined;
  /** Freshest Hermes price (WAD) of a feed. */
  latestPrice: (feedId: string) => bigint | undefined;
  rentOf: (size: number) => Promise<bigint>;
  /** Throws Rejected when a wallet may not have the relayer pay this transaction (limits, activation, budgets). */
  admit: (wallets: Address[], v: Verdict) => Promise<void>;
  /** A wallet's budget of Pyth posts that ended in a rejection: checked before posting, charged after a waste. */
  postAllowed: (wallet: Address) => boolean;
  postWasted: (wallet: Address) => void;
  maxIntentAge: number;
  futureTolerance: number;
  confirmTimeoutMs: number;
};

export function createRelay(d: RelayDeps) {
  const encode = (v: Verdict, relayerSignature: Uint8Array | null) =>
    getBase64Decoder().decode(getTransactionEncoder().encode({ messageBytes: v.messageBytes as never, signatures: { ...v.signatures, [d.relayer.address]: relayerSignature as never } })) as Base64EncodedWireTransaction;

  /** Simulates the transaction without the relayer's signature (the others were verified by the policy). */
  async function simulate(v: Verdict) {
    const { value } = await d.rpc
      .simulateTransaction(encode(v, null), { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: false, innerInstructions: true })
      .send();
    const keys = v.accountKeys;
    const inner: InnerInstruction[] = (value.innerInstructions ?? []).flatMap((group) =>
      group.instructions.map((ix) => {
        // System instructions come back parsed, the rest compiled.
        const raw = ix as unknown as { programId?: Address; programIdIndex?: number; accounts?: (Address | number)[]; data?: string; parsed?: InnerInstruction["parsed"] };
        return {
          programId: raw.programId ?? keys[raw.programIdIndex ?? -1]!,
          accounts: (raw.accounts ?? []).map((k) => (typeof k === "number" ? keys[k]! : k)),
          ...(raw.data !== undefined ? { data: Uint8Array.from(getBase58Encoder().encode(raw.data)) } : {}),
          ...(raw.parsed ? { parsed: raw.parsed } : {}),
        };
      }),
    );
    return { err: value.err, inner };
  }

  async function confirm(signature: Signature): Promise<{ ok: boolean; err?: unknown }> {
    const deadline = Date.now() + d.confirmTimeoutMs;
    while (Date.now() < deadline) {
      const { value } = await d.rpc.getSignatureStatuses([signature]).send();
      const s = value[0];
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { ok: s.err === null, err: s.err ?? undefined };
      await sleep(400);
    }
    throw new Rejected("Timeout", "not confirmed in time; check the signature before retrying");
  }

  /** The trade's event: position id and entry price of an open, exit price of a close. */
  async function fillOf(signature: Signature): Promise<{ positionId?: string; price?: string }> {
    const tx = await d.rpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
    for (const e of tx ? eventsFromTransaction(tx as unknown as JsonTransaction, d.policy().programId, d.eventAuthority) : []) {
      if (e.name === "PositionOpened") return { positionId: e.data.positionId.toString(), price: e.data.entryPrice.toString() };
      if (e.name === "PositionClosed") return { positionId: e.data.positionId.toString(), price: e.data.exitPrice.toString() };
    }
    return {};
  }

  /** Refreshes the trade's price account if the trade would fill at the freshest print. Returns the wallet charged. */
  async function refreshPrice(v: Verdict & { trade: NonNullable<Verdict["trade"]> }) {
    const t = v.trade;
    const m = d.marketOf(t.market);
    if (!m?.feedId) return; // retired: the frozen price, nothing to post
    const position = t.kind === "close" ? (await fetchPosition(d.rpc, t.position, { commitment: "confirmed" })).data : undefined;
    const wallet = t.kind === "open" ? t.user : position!.owner;
    // A session key's `user` is only known valid now (the first simulation passed every check before the price).
    await d.admit([wallet], v);
    if (!d.postAllowed(wallet)) throw new Rejected("RateLimited", "too many trades that failed after a price update: try again later");
    const price = d.latestPrice(m.feedId);
    if (price === undefined) throw new Rejected("NoPrice", "no current price for this market");
    const why = t.kind === "open" ? wouldFill(t, price, m.limits) : wouldFill({ kind: "close", priceLimit: t.priceLimit, position: position! }, price, m.limits);
    if (why) throw new Rejected("WouldNotFill", why);
    // Forward-only prices: at least as new as the signature and the market's last print, and the freshest we hold so
    // nobody can get ahead of the canonical account with a newer one.
    const min = t.signedAt > m.lastPublishTime ? t.signedAt : m.lastPublishTime;
    await d.poster(m.feedId, t.priceAccount, min, { latest: true });
    return wallet;
  }

  return {
    check: (wire: Uint8Array) => checkTransaction(wire, d.policy()),

    async submit(v: Verdict): Promise<RelayResult> {
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (v.trade) {
        if (v.trade.signedAt > now + BigInt(d.futureTolerance)) throw new Rejected("IntentExpired", "signedAt is in the future");
        if (now - v.trade.signedAt > BigInt(d.maxIntentAge)) throw new Rejected("IntentExpired", "signedAt is too old: sign again");
      }
      await d.admit(v.wallets, v);
      const budget = (await Promise.all(v.rentSizes.map(d.rentOf))).reduce((a, b) => a + b, 0n);

      let sim = await simulate(v);
      const code = customError(sim.err);
      if (v.trade && (sim.err === null || (code !== undefined && PRICE_ERRORS.has(code)))) {
        const charged = await refreshPrice(v as Verdict & { trade: NonNullable<Verdict["trade"]> });
        sim = await simulate(v);
        if (sim.err !== null && charged) d.postWasted(charged);
      }
      if (sim.err !== null) {
        // For opens, ConstraintSeeds means the position PDA used a stale `position_nonce`: the app rebuilds and re-signs.
        const { code, message } = describeError(sim.err);
        throw new Rejected(code, message);
      }
      auditRelayerSpend(sim.inner, d.relayer.address, budget);

      const signatureBytes = await signBytes(d.relayer.keyPair.privateKey, v.messageBytes);
      const signature = getBase58Decoder().decode(signatureBytes) as Signature;
      await d.rpc.sendTransaction(encode(v, signatureBytes), { encoding: "base64", skipPreflight: true, maxRetries: 5n }).send();
      const { ok, err } = await confirm(signature);
      if (!ok) return { signature, status: "failed", error: describeError(err) };
      const fill = v.trade ? await fillOf(signature).catch(() => undefined) : undefined;
      return { signature, status: "confirmed", ...fill };
    },
  };
}
