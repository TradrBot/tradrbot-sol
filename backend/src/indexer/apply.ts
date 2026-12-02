/**
 * Event handlers: each program event updates the tables, inside the transaction's DB transaction. Same bookkeeping as
 * the EVM indexer's handlers, plus the liquidation points pool (needs the platform-wide total before each
 * liquidation, so events must be applied in chain order — ingest.ts guarantees that).
 */
import type { ProgramEvent } from "../shared/events.js";
import { big, type Tx } from "./db.js";
import { liquidationPoolPoints, volumePoints } from "./points.js";

export type TxContext = {
  signature: string;
  at: bigint; // block time
  seqBase: bigint; // slot × 1e6 + order in slot × 1e3
  /** Position PDA → who signed its `open_position` (wallet or session key). */
  openSigners: Map<string, string>;
};

type Value = string | number | boolean | bigint | null | undefined;
export const q = (tx: Tx, sql: string, params: Value[] = []) =>
  tx.query(sql, params.map((v) => (typeof v === "bigint" ? v.toString() : (v ?? null))));

async function touchTrader(tx: Tx, user: string, at: bigint) {
  await q(tx, `INSERT INTO trader (address, first_seen, last_active) VALUES ($1, $2, $2) ON CONFLICT (address) DO UPDATE SET last_active = $2`, [user, at]);
}

async function ensureMarket(tx: Tx, id: number) {
  await q(tx, `INSERT INTO market (id) VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
}

type Activity = { kind: string; user?: string; market?: number; positionId?: bigint; isLong?: boolean; leverage?: number; notional?: bigint; price?: bigint; amount: bigint };

async function record(tx: Tx, c: TxContext, index: number, a: Activity) {
  await q(
    tx,
    `INSERT INTO activity (id, seq, kind, "user", market, position_id, is_long, leverage, notional, price, amount, timestamp, tx)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
    [`${c.signature}-${index}`, c.seqBase + BigInt(index), a.kind, a.user, a.market, a.positionId, a.isLong, a.leverage, a.notional, a.price, a.amount, c.at, c.signature],
  );
}

async function protocolSnapshot(tx: Tx, c: TxContext, index: number) {
  await q(
    tx,
    `INSERT INTO protocol_point (id, seq, timestamp, trader_pnl, fees, total_queued, deposits, withdrawals, rewards_pushed, volume, open, long_oi, short_oi)
     SELECT $1, $2, $3, p.trader_pnl, p.fees, p.total_queued, p.deposits, p.withdrawals, p.rewards_pushed, p.volume, p.open,
       (SELECT COALESCE(SUM(long_oi), 0) FROM market), (SELECT COALESCE(SUM(short_oi), 0) FROM market)
     FROM protocol p WHERE p.id = 1 ON CONFLICT DO NOTHING`,
    [`${c.signature}-${index}`, c.seqBase + BigInt(index), c.at],
  );
}

async function marketSnapshot(tx: Tx, c: TxContext, index: number, market: number) {
  await q(
    tx,
    `INSERT INTO market_point (id, seq, market, timestamp, long_oi, short_oi) SELECT $1, $2, id, $3, long_oi, short_oi FROM market WHERE id = $4 ON CONFLICT DO NOTHING`,
    [`${c.signature}-${index}`, c.seqBase + BigInt(index), c.at, market],
  );
}

/** Applies a transaction's events in order. */
export async function applyEvents(tx: Tx, c: TxContext, events: ProgramEvent[]) {
  const holdFees = new Map<bigint, bigint>(); // HoldFeeCharged comes right before its PositionClosed
  for (const [i, ev] of events.entries()) {
    switch (ev.name) {
      case "PositionOpened": {
        const e = ev.data;
        const notional = e.margin * BigInt(e.leverage);
        await q(
          tx,
          `INSERT INTO position (id, address, "user", market, is_long, margin, leverage, notional, entry_price, liq_buffer_bps, agent, signer, status, opened_at, open_tx)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open',$13,$14)`,
          [e.positionId, e.position, e.user, e.market, e.isLong, e.margin, e.leverage, notional, e.entryPrice, e.liqBufferBps, e.agent, c.openSigners.get(e.position), c.at, c.signature],
        );
        await ensureMarket(tx, e.market);
        await q(tx, `UPDATE market SET long_oi = long_oi + $2, short_oi = short_oi + $3, open = open + 1, trades = trades + 1, volume = volume + $4 WHERE id = $1`, [
          e.market,
          e.isLong ? notional : 0n,
          e.isLong ? 0n : notional,
          notional,
        ]);
        await touchTrader(tx, e.user, c.at);
        await q(tx, `UPDATE trader SET trades = trades + 1, open = open + 1, volume = volume + $2, first_agent_trade_at = CASE WHEN $3 THEN COALESCE(first_agent_trade_at, $4) ELSE first_agent_trade_at END WHERE address = $1`, [e.user, notional, e.agent, c.at]);
        await q(tx, `UPDATE protocol SET trades = trades + 1, open = open + 1, volume = volume + $1 WHERE id = 1`, [notional]);
        await record(tx, c, i, { kind: "open", user: e.user, market: e.market, positionId: e.positionId, isLong: e.isLong, leverage: e.leverage, notional, price: e.entryPrice, amount: e.margin });
        await marketSnapshot(tx, c, i, e.market);
        await protocolSnapshot(tx, c, i);
        break;
      }
      case "HoldFeeCharged":
        holdFees.set(ev.data.positionId, ev.data.amount);
        break;
      case "PositionClosed": {
        const e = ev.data;
        const hold = holdFees.get(e.positionId) ?? 0n;
        await settle(tx, c, i, e.positionId, { status: "closed", exitPrice: e.exitPrice, payout: e.payout, loss: e.loss + hold, fee: e.fee + hold });
        break;
      }
      case "PositionLiquidated": {
        const e = ev.data;
        await settle(tx, c, i, e.positionId, { status: "liquidated", exitPrice: e.price, payout: 0n, loss: e.margin, fee: e.fee });
        break;
      }
      case "Deposited": {
        const e = ev.data;
        await q(tx, `INSERT INTO transfer (id, "user", kind, amount, activation_fee, timestamp, tx) VALUES ($1,$2,'deposit',$3,$4,$5,$6)`, [
          `${c.signature}-${i}`,
          e.user,
          e.amount,
          e.activationFee > 0n ? e.activationFee : null,
          c.at,
          c.signature,
        ]);
        await touchTrader(tx, e.user, c.at);
        await q(tx, `UPDATE trader SET deposited = deposited + $2, first_deposit_at = COALESCE(first_deposit_at, $3) WHERE address = $1`, [e.user, e.amount, c.at]);
        await q(tx, `UPDATE protocol SET deposits = deposits + $1 WHERE id = 1`, [e.amount]);
        await record(tx, c, i, { kind: "deposit", user: e.user, amount: e.amount });
        await protocolSnapshot(tx, c, i);
        break;
      }
      case "Withdrawn": {
        const e = ev.data;
        await q(tx, `INSERT INTO transfer (id, "user", kind, amount, "to", timestamp, tx) VALUES ($1,$2,'withdraw',$3,$4,$5,$6)`, [`${c.signature}-${i}`, e.user, e.amount, e.to, c.at, c.signature]);
        await touchTrader(tx, e.user, c.at);
        await q(tx, `UPDATE trader SET withdrawn = withdrawn + $2 WHERE address = $1`, [e.user, e.amount]);
        await q(tx, `UPDATE protocol SET withdrawals = withdrawals + $1 WHERE id = 1`, [e.amount]);
        await record(tx, c, i, { kind: "withdraw", user: e.user, amount: e.amount });
        await protocolSnapshot(tx, c, i);
        break;
      }
      case "PayoutQueued": {
        const e = ev.data;
        await q(tx, `INSERT INTO queue_entry (index, "user", amount, remaining, paid, queued_at, tx) VALUES ($1,$2,$3,$3,0,$4,$5)`, [e.index, e.user, e.amount, c.at, c.signature]);
        await q(tx, `UPDATE protocol SET total_queued = total_queued + $1 WHERE id = 1`, [e.amount]);
        await record(tx, c, i, { kind: "queued", user: e.user, amount: e.amount });
        await protocolSnapshot(tx, c, i);
        break;
      }
      case "QueuePaid": {
        const e = ev.data;
        await q(tx, `UPDATE queue_entry SET remaining = remaining - $2, paid = paid + $2, paid_at = CASE WHEN remaining = $2 THEN $3 ELSE NULL END WHERE index = $1`, [e.index, e.amount, c.at]);
        await q(tx, `UPDATE protocol SET total_queued = total_queued - $1 WHERE id = 1`, [e.amount]);
        await record(tx, c, i, { kind: "queuePaid", user: e.user, amount: e.amount });
        await protocolSnapshot(tx, c, i);
        break;
      }
      case "MarketListed":
        await ensureMarket(tx, ev.data.market);
        break;
      case "MarketRetired":
        await ensureMarket(tx, ev.data.market);
        await q(tx, `UPDATE market SET retired = true, frozen_price = $2 WHERE id = $1`, [ev.data.market, ev.data.frozenPrice]);
        break;
      case "Heartbeat":
        await q(tx, `UPDATE protocol SET last_heartbeat = $1 WHERE id = 1`, [c.at]);
        break;
      case "RewardsPushed":
        await q(tx, `UPDATE protocol SET rewards_pushed = rewards_pushed + $1 WHERE id = 1`, [ev.data.toPoints]);
        await record(tx, c, i, { kind: "distribution", amount: ev.data.toPoints });
        await protocolSnapshot(tx, c, i);
        break;
      case "RewardPaid": {
        const e = ev.data;
        await q(tx, `INSERT INTO reward (round, "user", amount, at, tx) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [e.round, e.user, e.amount, c.at, c.signature]);
        await touchTrader(tx, e.user, c.at);
        await q(tx, `UPDATE trader SET rewards = rewards + $2 WHERE address = $1`, [e.user, e.amount]);
        await record(tx, c, i, { kind: "reward", user: e.user, amount: e.amount });
        break;
      }
      case "SessionRegistered": {
        const e = ev.data;
        // Registering the same key again renews it (and the program resets `is_agent`).
        await q(
          tx,
          `INSERT INTO session_key ("user", key, expiry, revoked, is_agent, registered_at) VALUES ($1,$2,$3,false,false,$4)
           ON CONFLICT ("user", key) DO UPDATE SET expiry = $3, revoked = false, is_agent = false, registered_at = $4`,
          [e.user, e.key, e.expiry, c.at],
        );
        break;
      }
      case "SessionRevoked":
        await q(tx, `UPDATE session_key SET revoked = true WHERE "user" = $1 AND key = $2`, [ev.data.user, ev.data.key]);
        break;
      case "AllSessionsRevoked":
        await q(tx, `UPDATE session_key SET revoked = true WHERE "user" = $1`, [ev.data.user]);
        break;
      case "AgentKeySet":
        await q(tx, `UPDATE session_key SET is_agent = $3 WHERE "user" = $1 AND key = $2`, [ev.data.user, ev.data.key, ev.data.isAgent]);
        break;
    }
  }
}

type Result = { status: "closed" | "liquidated"; exitPrice: bigint; payout: bigint; loss: bigint; fee: bigint };

/** Close or liquidation: OI out of the market, result into the trader and the protocol, points at close. */
async function settle(tx: Tx, c: TxContext, i: number, positionId: bigint, r: Result) {
  const { rows } = await q(tx, `SELECT "user", market, is_long, margin, leverage, notional, opened_at FROM position WHERE id = $1`, [positionId]);
  const p = rows[0] as { user: string; market: number; is_long: boolean; margin: string; leverage: number; notional: string; opened_at: string } | undefined;
  if (!p) throw new Error(`position ${positionId} closed but never seen opening (indexing started late?)`);
  const notional = big(p.notional);
  const liquidated = r.status === "liquidated";
  const pnl = r.payout - r.loss;
  const points = volumePoints(notional, c.at - big(p.opened_at), liquidated);
  let bonus = 0n;
  if (liquidated) {
    const { rows: pr } = await q(tx, `SELECT liquidated_margin FROM protocol WHERE id = 1`);
    bonus = liquidationPoolPoints(big(pr[0]?.liquidated_margin), r.loss);
    await q(tx, `UPDATE protocol SET liquidated_margin = liquidated_margin + $1 WHERE id = 1`, [r.loss]);
  }
  await q(tx, `UPDATE position SET status = $2, exit_price = $3, payout = $4, loss = $5, fee = $6, pnl = $7, points = $8, bonus_points = $9, closed_at = $10, close_tx = $11 WHERE id = $1`, [
    positionId,
    r.status,
    r.exitPrice,
    r.payout,
    r.loss,
    r.fee,
    pnl,
    points,
    bonus,
    c.at,
    c.signature,
  ]);
  await q(tx, `UPDATE market SET long_oi = long_oi - $2, short_oi = short_oi - $3, open = open - 1, liquidations = liquidations + $4 WHERE id = $1`, [
    p.market,
    p.is_long ? notional : 0n,
    p.is_long ? 0n : notional,
    liquidated ? 1 : 0,
  ]);
  await touchTrader(tx, p.user, c.at);
  await q(
    tx,
    `UPDATE trader SET open = open - 1, wins = wins + $2, losses = losses + $3, liquidations = liquidations + $4, realized_pnl = realized_pnl + $5, fees_paid = fees_paid + $6 WHERE address = $1`,
    [p.user, pnl > 0n ? 1 : 0, pnl < 0n ? 1 : 0, liquidated ? 1 : 0, pnl, r.fee],
  );
  await q(tx, `UPDATE protocol SET open = open - 1, fees = fees + $1, trader_pnl = trader_pnl + $2 WHERE id = 1`, [r.fee, pnl]);
  await record(tx, c, i, { kind: liquidated ? "liquidation" : "close", user: p.user, market: p.market, positionId, isLong: p.is_long, leverage: p.leverage, notional, price: r.exitPrice, amount: pnl });
  await marketSnapshot(tx, c, i, p.market);
  await protocolSnapshot(tx, c, i);
}
