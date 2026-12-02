/**
 * Points-rewards distributor (port of the EVM TradrBotPointsRewards flow, rounds now live in the program):
 * - `push_rewards` moves the stakers' half of the fees (plus LP above `staker_reward_cap` while nobody waits) into the
 *   points pool, when it reaches `minPush` or once per `pushEveryMs`;
 * - once a round's window [round_start, round_start + round_length) is over and the indexer has passed its end:
 *   `open_round` freezes the pool as the budget, `pay_rewards` credits each wallet budget × its points / all points
 *   (points from the indexer's `/api/points/window`, derived from public closes, so anyone can recompute), and
 *   `close_round` returns the rest and starts the next window.
 * Restart-safe: wallets whose `rewarded_round` already equals the round are skipped; a wallet without a user account
 * can't be credited and is skipped too (its share goes back to the pool).
 */
import { AccountRole, type Address, type KeyPairSigner } from "@solana/kit";
import {
  fetchAllMaybeUserAccount,
  findUserAccountPda,
  getCloseRoundInstruction,
  getOpenRoundInstruction,
  getPayRewardsInstruction,
  getPushRewardsInstruction,
} from "@tradrbot/solana-client";

import { programId } from "../shared/config.js";
import { usd } from "../shared/http.js";
import { configAddress, readConfig, type Connection, type Sender } from "../shared/solana.js";
import { pushPlan, rewardShares } from "./decide.js";

export function createRewards(o: {
  conn: Connection;
  distributor: KeyPairSigner;
  send: Sender;
  indexerUrl: string;
  batch: number;
  minPush: bigint;
  pushEveryMs: number;
  log: (m: string) => void;
}) {
  let lastPushAt: number | undefined;
  let lastRound: { round: string; paid: number; amount: string; at: string } | undefined;
  const opts = { programAddress: programId() };

  async function indexedUntil(): Promise<number> {
    const res = await fetch(`${o.indexerUrl}/status`, { signal: AbortSignal.timeout(8_000) });
    return Number(((await res.json()) as { indexedUntil?: number }).indexedUntil ?? 0);
  }

  async function windowPoints(from: bigint, to: bigint) {
    const res = await fetch(`${o.indexerUrl}/api/points/window?from=${from}&to=${to}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`indexer /api/points/window: ${res.status}`);
    const body = (await res.json()) as { users: { user: string; points: string }[] };
    return body.users.map((u) => ({ user: u.user, points: BigInt(u.points) }));
  }

  return {
    async tick() {
      let cfg = await readConfig(o.conn.rpc);
      if (cfg.distributor !== o.distributor.address) return;
      const config = await configAddress();
      const signer = o.distributor;

      const plan = pushPlan({
        accrued: cfg.stakerFeeAccrued,
        queueEmpty: cfg.queueHead === cfg.queueTail,
        trackedLp: cfg.trackedLp,
        cap: cfg.limits.stakerRewardCap,
        lpCash: cfg.lpCash,
        minPush: o.minPush,
        lastPushAt,
        maxIntervalMs: o.pushEveryMs,
        nowMs: Date.now(),
      });
      if (plan.due) {
        const sig = await o.send([getPushRewardsInstruction({ signer, config }, opts)]);
        lastPushAt = Date.now();
        o.log(`push_rewards ${usd(plan.total)} · ${sig}`);
      }

      const end = cfg.roundStart + BigInt(cfg.roundLength);
      if (!cfg.roundOpen) {
        if (BigInt(Math.floor(Date.now() / 1000)) < end) return;
        if ((await indexedUntil()) < Number(end) + 30) return; // every close of the window must be indexed
        o.log(`open_round ${cfg.round} · ${await o.send([getOpenRoundInstruction({ signer, config }, opts)])}`);
        cfg = await readConfig(o.conn.rpc);
      }

      const owed = rewardShares(cfg.roundBudget, await windowPoints(cfg.roundStart, end));
      let paid = 0;
      let amount = 0n;
      for (let i = 0; i < owed.length; i += o.batch) {
        const slice = owed.slice(i, i + o.batch);
        const accounts = await Promise.all(slice.map(async (u) => (await findUserAccountPda({ owner: u.user as Address }, opts))[0]));
        const states = await fetchAllMaybeUserAccount(o.conn.rpc, accounts);
        const todo = slice.map((u, k) => ({ ...u, account: accounts[k]!, state: states[k]! })).filter((u) => u.state.exists && u.state.data.rewardedRound < cfg.round);
        if (!todo.length) continue;
        const ix = getPayRewardsInstruction({ signer, config, amounts: todo.map((u) => u.amount) }, opts);
        await o.send([{ ...ix, accounts: [...ix.accounts, ...todo.map((u) => ({ address: u.account, role: AccountRole.WRITABLE }))] }]);
        paid += todo.length;
        amount += todo.reduce((s, u) => s + u.amount, 0n);
      }
      const sig = await o.send([getCloseRoundInstruction({ signer, config }, opts)]);
      lastRound = { round: cfg.round.toString(), paid, amount: usd(amount), at: new Date().toISOString() };
      o.log(`round ${cfg.round}: ${paid} wallets, ${usd(amount)} USDG · close ${sig}`);
    },
    status: () => ({ lastPushAt: lastPushAt ? new Date(lastPushAt).toISOString() : null, lastRound: lastRound ?? null }),
  };
}
