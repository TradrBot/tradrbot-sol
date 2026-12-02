/**
 * Market-risk keeper: one position can be at most `multiple` × the pool's equity (free cash + side bucket − queued
 * wins), never below `floor` and never above the market's own `max_notional`. At launch the pool is ~$0, so that is
 * the floor. Writes `set_market_risk` (market_keeper role) only when the cap moves by more than `minChangeBps`.
 */
import { getSetMarketRiskInstruction } from "@tradrbot/solana-client";
import type { KeyPairSigner } from "@solana/kit";

import { programId } from "../shared/config.js";
import { usd } from "../shared/http.js";
import { allMarkets, configAddress, readConfig, type Connection, type Sender } from "../shared/solana.js";
import { shouldUpdate, targetCap } from "./decide.js";

export function createSizeCapper(o: { conn: Connection; keeper: KeyPairSigner; send: Sender; floor: bigint; multiple: number; minChangeBps: number; log: (m: string) => void }) {
  let last: { at: string; equity: string; caps: Record<number, string> } | undefined;
  let isKeeper: boolean | undefined;

  return {
    async tick() {
      const cfg = await readConfig(o.conn.rpc);
      isKeeper = cfg.marketKeeper === o.keeper.address || cfg.admin === o.keeper.address;
      if (!isKeeper) return;
      const equity = cfg.lpCash + cfg.sideBucket - cfg.totalQueued;
      const caps: Record<number, string> = {};
      for (const m of await allMarkets(o.conn.rpc)) {
        if (m.data.retired) continue;
        const target = targetCap(equity, o.floor, o.multiple, m.data.config.maxNotional);
        caps[m.data.id] = usd(target);
        if (!shouldUpdate(m.data.risk.maxNotional, target, o.minChangeBps)) continue;
        const ix = getSetMarketRiskInstruction(
          { signer: o.keeper, config: await configAddress(), market: m.address, risk: { ...m.data.risk, maxNotional: target } },
          { programAddress: programId() },
        );
        const signature = await o.send([ix]);
        o.log(`market ${m.data.id}: max per position ${usd(m.data.risk.maxNotional)} → ${usd(target)} (pool ${usd(equity)}) · ${signature}`);
      }
      last = { at: new Date().toISOString(), equity: usd(equity), caps };
    },
    status: () => ({ isMarketKeeper: isKeeper ?? null, last: last ?? null }),
  };
}
