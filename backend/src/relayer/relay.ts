/**
 * One `POST /tx`: policy → simulate → (trades) refresh the market's price account → simulate again → co-sign, send,
 * confirm. The price account is refreshed only after a first simulation shows the trade would pass every other check,
 * so a bad request never makes the relayer pay for a Pyth post.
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
import { TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD, TRADRBOT_SOLANA_ERROR__STALE_PRICE } from "@tradrbot/solana-client";

import { eventsFromLogs } from "../shared/events.js";
import { customError, describeError } from "../shared/program-errors.js";
import { sleep } from "../shared/process.js";
import type { PythPoster } from "../shared/pyth-poster.js";
import type { Rpc } from "../shared/solana.js";
import { auditRelayerSpend, checkTransaction, Rejected, type InnerInstruction, type PolicyContext, type Verdict } from "./policy.js";

const PRICE_ERRORS = new Set<number>([TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD, TRADRBOT_SOLANA_ERROR__STALE_PRICE]);

/** `price`: the fill (entry for an open, exit for a close), WAD. */
export type RelayResult = { signature: Signature; status: "confirmed" | "failed"; positionId?: string; price?: string; error?: { code: string; message: string } };

export type RelayDeps = {
  rpc: Rpc;
  relayer: KeyPairSigner;
  policy: () => PolicyContext;
  poster: PythPoster;
  /** The market's Pyth feed; undefined for retired markets (they settle at the frozen price). */
  feedOf: (market: Address) => string | undefined;
  /** The market's forward-only reference: prints older than this are refused on-chain. */
  lastPublishTimeOf: (market: Address) => bigint;
  rentOf: (size: number) => Promise<bigint>;
  maxIntentAge: number;
  futureTolerance: number;
  confirmTimeoutMs: number;
};

export function createRelay(d: RelayDeps) {
  async function simulate(wire: Base64EncodedWireTransaction, accountKeys: readonly Address[]) {
    const { value } = await d.rpc
      .simulateTransaction(wire, { encoding: "base64", commitment: "confirmed", sigVerify: true, replaceRecentBlockhash: false, innerInstructions: true })
      .send();
    const inner: InnerInstruction[] = (value.innerInstructions ?? []).flatMap((group) =>
      group.instructions.map((ix) => {
        const raw = ix as unknown as { programId?: Address; programIdIndex?: number; accounts?: (Address | number)[]; data?: string; parsed?: InnerInstruction["parsed"] };
        const keyOf = (k: Address | number) => (typeof k === "number" ? accountKeys[k]! : k);
        return {
          programId: raw.programId ?? accountKeys[raw.programIdIndex ?? -1]!,
          accounts: (raw.accounts ?? []).map(keyOf),
          ...(raw.data !== undefined ? { data: Uint8Array.from(getBase58Encoder().encode(raw.data)) } : {}),
          ...(raw.parsed ? { parsed: raw.parsed } : {}),
        };
      }),
    );
    return { err: value.err, logs: value.logs ?? [], inner };
  }

  async function sign(v: Verdict): Promise<{ wire: Base64EncodedWireTransaction; signature: Signature }> {
    const sig = await signBytes(d.relayer.keyPair.privateKey, v.messageBytes);
    const bytes = getTransactionEncoder().encode({ messageBytes: v.messageBytes as never, signatures: { ...v.signatures, [d.relayer.address]: sig } });
    return { wire: getBase64Decoder().decode(bytes) as Base64EncodedWireTransaction, signature: getBase58Decoder().decode(sig) as Signature };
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
    for (const e of eventsFromLogs(tx?.meta?.logMessages ?? [], d.policy().programId).events) {
      if (e.name === "PositionOpened") return { positionId: e.data.positionId.toString(), price: e.data.entryPrice.toString() };
      if (e.name === "PositionClosed") return { positionId: e.data.positionId.toString(), price: e.data.exitPrice.toString() };
    }
    return {};
  }

  return {
    check: (wire: Uint8Array) => checkTransaction(wire, d.policy()),

    async submit(v: Verdict): Promise<RelayResult> {
      const ctx = d.policy();
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (v.trade) {
        if (v.trade.signedAt > now + BigInt(d.futureTolerance)) throw new Rejected("IntentExpired", "signedAt is in the future");
        if (now - v.trade.signedAt > BigInt(d.maxIntentAge)) throw new Rejected("IntentExpired", "signedAt is too old: sign again");
      }
      const budget = (await Promise.all(v.rentSizes.map(d.rentOf))).reduce((a, b) => a + b, 0n);
      const { wire, signature } = await sign(v);

      let sim = await simulate(wire, v.accountKeys);
      const code = customError(sim.err);
      const feedId = v.trade && d.feedOf(v.trade.market);
      if (v.trade && feedId && (sim.err === null || (code !== undefined && PRICE_ERRORS.has(code)))) {
        // Forward-only prices: the account must be at least as new as the user's signature and the market's last use,
        // and is brought up to the freshest Hermes print so nobody can get ahead of it with a newer one.
        const min = [v.trade.signedAt, d.lastPublishTimeOf(v.trade.market)].reduce((a, b) => (a > b ? a : b));
        await d.poster(feedId, v.trade.priceAccount, min, { latest: true });
        sim = await simulate(wire, v.accountKeys);
      }
      if (sim.err !== null) {
        // For opens, ConstraintSeeds means the position PDA used a stale `position_nonce`: the app rebuilds and re-signs.
        const { code, message } = describeError(sim.err);
        throw new Rejected(code, message);
      }
      auditRelayerSpend(sim.inner, ctx.relayer, budget);

      await d.rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true, maxRetries: 5n }).send();
      const { ok, err } = await confirm(signature);
      if (!ok) return { signature, status: "failed", error: describeError(err) };
      const fill = v.trade ? await fillOf(signature).catch(() => undefined) : undefined;
      return { signature, status: "confirmed", ...fill };
    },
  };
}
