/**
 * Ingestion: every successful transaction of the program, oldest first, at `confirmed`. Signatures come from
 * `getSignaturesForAddress` (the backfill and the live path are the same loop, paging back to the last indexed
 * signature); a `logsSubscribe` on the program only wakes the loop up early. Each transaction is applied in one DB
 * transaction together with the cursor, so a crash never half-applies or skips one.
 */
import {
  AccountRole,
  getBase58Encoder,
  type Address,
  type Signature,
} from "@solana/kit";
import { parseTradrbotSolanaInstruction, TradrbotSolanaInstruction } from "@tradrbot/solana-client";

import { eventsFromLogs } from "../shared/events.js";
import { safeError, sleep } from "../shared/process.js";
import type { Connection } from "../shared/solana.js";
import { applyEvents } from "./apply.js";
import type { Db } from "./db.js";

const PAGE = 1000;

type JsonTx = {
  slot: bigint;
  blockTime: bigint | null;
  meta: { err: unknown; logMessages: readonly string[] | null } | null;
  transaction: { message: { accountKeys: readonly Address[]; instructions: readonly { programIdIndex: number; accounts: readonly number[]; data: string }[] } };
};

/** Each `open_position` of the transaction, in order: who signed it (wallet or session key) and the position's PDA. */
export function opensOf(tx: JsonTx, programId: Address): { authority: string; position: string }[] {
  const keys = tx.transaction.message.accountKeys;
  const out: { authority: string; position: string }[] = [];
  for (const ix of tx.transaction.message.instructions) {
    if (keys[ix.programIdIndex] !== programId) continue;
    try {
      const parsed = parseTradrbotSolanaInstruction({
        programAddress: programId,
        accounts: ix.accounts.map((i) => ({ address: keys[i]!, role: AccountRole.READONLY })),
        data: Uint8Array.from(getBase58Encoder().encode(ix.data)),
      });
      if (parsed.instructionType === TradrbotSolanaInstruction.OpenPosition) out.push({ authority: parsed.accounts.authority.address, position: parsed.accounts.position.address });
    } catch {
      // not one of ours to read (or malformed: it failed anyway)
    }
  }
  return out;
}

export function startIngest(o: { conn: Connection; db: Db; programId: Address; pollMs: number; log: (m: string) => void }) {
  let wake: (() => void) | undefined;
  let running = true;
  let lastLoopAt = Date.now();
  const status = { slot: 0n, indexedUntil: 0, signature: "" };
  const controller = new AbortController();

  async function cursor() {
    const { rows } = await o.db.query(`SELECT signature, slot, block_time FROM cursor WHERE id = 1`);
    const r = rows[0] as { signature: string; slot: string; block_time: string } | undefined;
    if (r) Object.assign(status, { signature: r.signature, slot: BigInt(r.slot), indexedUntil: Number(r.block_time) });
    return r?.signature as Signature | undefined;
  }

  /** Signatures after `until`, oldest first. */
  async function newSignatures(until: Signature | undefined) {
    const out: { signature: Signature; slot: bigint; err: unknown }[] = [];
    let before: Signature | undefined;
    for (;;) {
      const page = await o.conn.rpc.getSignaturesForAddress(o.programId, { limit: PAGE, until, before, commitment: "confirmed" }).send();
      out.push(...page);
      if (page.length < PAGE) break;
      before = page.at(-1)!.signature;
    }
    return out.reverse();
  }

  async function ingest(sig: { signature: Signature; slot: bigint; err: unknown }, order: number) {
    const tx = sig.err
      ? null
      : ((await o.conn.rpc.getTransaction(sig.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send()) as unknown as JsonTx | null);
    if (!sig.err && !tx) throw new Error(`transaction ${sig.signature} not found yet`);
    const at = BigInt(tx?.blockTime ?? Math.floor(Date.now() / 1000));
    const client = await o.db.connect();
    try {
      await client.query("BEGIN");
      if (tx && !tx.meta?.err) {
        const { events, truncated } = eventsFromLogs(tx.meta?.logMessages ?? [], o.programId);
        if (truncated) o.log(`⚠ logs truncated in ${sig.signature}: some events may be missing`);
        await applyEvents(client, { signature: sig.signature, at, seqBase: sig.slot * 1_000_000n + BigInt(order) * 1_000n, opens: opensOf(tx, o.programId) }, events);
      }
      await client.query(
        `INSERT INTO cursor (id, signature, slot, block_time) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET signature = $1, slot = $2, block_time = $3`,
        [sig.signature, sig.slot.toString(), at.toString()],
      );
      await client.query("COMMIT");
      Object.assign(status, { signature: sig.signature, slot: sig.slot, indexedUntil: Number(at) });
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async function loop() {
    while (running) {
      lastLoopAt = Date.now();
      try {
        const sigs = await newSignatures(await cursor());
        let slot = -1n;
        let order = 0;
        for (const s of sigs) {
          order = s.slot === slot ? order + 1 : 0;
          slot = s.slot;
          await ingest(s, order);
        }
        // Nothing new: the chain is idle, so the index is current up to now (the rewards keeper waits on this).
        if (!sigs.length) status.indexedUntil = Math.max(status.indexedUntil, Math.floor(Date.now() / 1000) - 2);
      } catch (e) {
        o.log(`ingest: ${safeError(e)}`);
      }
      await Promise.race([sleep(o.pollMs), new Promise<void>((r) => (wake = r))]);
    }
  }

  async function subscribe() {
    const stream = await o.conn.subscriptions.logsNotifications({ mentions: [o.programId] }, { commitment: "confirmed" }).subscribe({ abortSignal: controller.signal });
    for await (const _ of stream) wake?.();
  }

  void loop();
  void subscribe().catch((e) => o.log(`logs subscription ended: ${safeError(e)}`));
  return {
    status: () => ({ ...status, slot: status.slot.toString(), live: Date.now() - lastLoopAt < 60_000 }),
    stop() {
      running = false;
      controller.abort();
      wake?.();
    },
  };
}
