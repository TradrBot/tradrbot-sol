/**
 * Stale-session sweeper: `close_stale_session` (permissionless) closes sessions that expired or were killed by an epoch
 * bump, and returns their rent to whoever paid it (the relayer, usually). Without this, rent stays locked in dead
 * sessions and each wallet's live-session cap (relayer policy) counts against keys nobody can use.
 */
import { fetchAllMaybeUserAccount, findUserAccountPda, getCloseStaleSessionInstruction, getSessionDecoder, SESSION_DISCRIMINATOR } from "@tradrbot/solana-client";

import { programId } from "../shared/config.js";
import { eventAuthority } from "../shared/events.js";
import { programAccounts, type Connection, type Sender } from "../shared/solana.js";

/** Stale = expired, or from an older epoch than the user's (the program needs the user account to check). */
export function isStale(s: { expiry: bigint; epoch: bigint }, userEpoch: bigint | undefined, now: bigint) {
  return userEpoch !== undefined && (s.expiry <= now || s.epoch !== userEpoch);
}

export function createSessionSweeper(o: { conn: Connection; send: Sender; perTx: number; log: (m: string) => void }) {
  let closed = 0;
  return {
    async tick() {
      const opts = { programAddress: programId() };
      const sessions = await programAccounts(o.conn.rpc, SESSION_DISCRIMINATOR, (d) => getSessionDecoder().decode(d));
      if (!sessions.length) return;
      const users = [...new Set(sessions.map((s) => s.data.user))];
      const pdas = await Promise.all(users.map(async (u) => (await findUserAccountPda({ owner: u }, opts))[0]));
      const accounts = await fetchAllMaybeUserAccount(o.conn.rpc, pdas, { commitment: "confirmed" });
      const epochOf = new Map(users.map((u, i) => [u, accounts[i]!.exists ? accounts[i]!.data.sessionEpoch : undefined]));
      const now = BigInt(Math.floor(Date.now() / 1000));
      const stale = sessions.filter((s) => isStale(s.data, epochOf.get(s.data.user), now));
      const authority = await eventAuthority();
      for (let i = 0; i < stale.length; i += o.perTx) {
        const batch = stale.slice(i, i + o.perTx);
        const ixs = batch.map((s) =>
          getCloseStaleSessionInstruction(
            { session: s.address, userAccount: pdas[users.indexOf(s.data.user)]!, rentPayer: s.data.rentPayer, eventAuthority: authority, program: programId() },
            opts,
          ),
        );
        const sig = await o.send(ixs);
        closed += batch.length;
        o.log(`closed ${batch.length} stale sessions · ${sig}`);
      }
    },
    status: () => ({ closed }),
  };
}
