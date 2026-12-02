/**
 * Harvester: while winners wait in the payout queue, losses pile up in `side_bucket` and only `harvest` pays them out,
 * FIFO from the head. Remaining accounts per entry: [queue entry, the entry's user account, the entry's rent payer].
 * Anyone can call it.
 *
 * Entries are PDAs ["queue", position id, slot], so their address doesn't follow from the FIFO index: they are found
 * by scanning the program's `QueueEntry` accounts and sorted by `index`. `QueueEntry` isn't in the IDL (no instruction
 * names it), so the generated client has no decoder for it: this one mirrors `state.rs` with kit codecs.
 */
import { createHash } from "node:crypto";

import { AccountRole, fixDecoderSize, getAddressDecoder, getBytesDecoder, getStructDecoder, getU64Decoder, getU8Decoder, type Address } from "@solana/kit";
import { findUserAccountPda, getHarvestInstruction } from "@tradrbot/solana-client";

import { programId } from "../shared/config.js";
import { configAddress, programAccounts, readConfig, type Connection, type Sender } from "../shared/solana.js";
import { harvestDue } from "./decide.js";

const QUEUE_ENTRY_DISCRIMINATOR = createHash("sha256").update("account:QueueEntry").digest().subarray(0, 8);
const queueEntryDecoder = getStructDecoder([
  ["discriminator", fixDecoderSize(getBytesDecoder(), 8)],
  ["index", getU64Decoder()],
  ["user", getAddressDecoder()],
  ["amount", getU64Decoder()],
  ["rentPayer", getAddressDecoder()],
  ["bump", getU8Decoder()],
]);

export function createHarvester(o: { conn: Connection; send: Sender; maxEntries: number; minPay: bigint; log: (m: string) => void }) {
  let last: { at: string; signature: string; entries: number } | undefined;

  async function pendingEntries(head: bigint) {
    const all = await programAccounts(o.conn.rpc, QUEUE_ENTRY_DISCRIMINATOR, (d) => queueEntryDecoder.decode(d));
    return all.filter((e) => e.data.index >= head).sort((a, b) => (a.data.index < b.data.index ? -1 : 1));
  }

  return {
    async tick() {
      const cfg = await readConfig(o.conn.rpc);
      const head = cfg.queueHead;
      if (head >= cfg.queueTail) return;
      const entries = await pendingEntries(head);
      if (!harvestDue({ head, tail: cfg.queueTail, sideBucket: cfg.sideBucket, lpCash: cfg.lpCash, nextOwed: entries[0]?.data.amount ?? 0n, minPay: o.minPay })) return;
      const remaining: { address: Address; role: AccountRole }[] = [];
      let available = cfg.sideBucket + cfg.lpCash;
      // Contiguous from the head: the program pays strictly in index order.
      for (const [k, e] of entries.slice(0, o.maxEntries).entries()) {
        if (e.data.index !== head + BigInt(k) || available <= 0n) break;
        const [userAccount] = await findUserAccountPda({ owner: e.data.user }, { programAddress: programId() });
        remaining.push({ address: e.address, role: AccountRole.WRITABLE }, { address: userAccount, role: AccountRole.WRITABLE }, { address: e.data.rentPayer, role: AccountRole.WRITABLE });
        available -= e.data.amount;
      }
      if (!remaining.length) return;
      const ix = getHarvestInstruction({ config: await configAddress() }, { programAddress: programId() });
      const signature = await o.send([{ ...ix, accounts: [...ix.accounts, ...remaining] }]);
      last = { at: new Date().toISOString(), signature, entries: remaining.length / 3 };
      o.log(`harvest: ${last.entries} entries · ${signature}`);
    },
    status: () => ({ last: last ?? null }),
  };
}
