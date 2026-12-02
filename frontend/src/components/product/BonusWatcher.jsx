import { useEffect } from "react";

import { useTradingSession } from "@/hooks/useTradingSession";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchPoints } from "@/lib/tradrbotApi";
import { announcePoints } from "@/lib/points";

// One-time bonuses land in the season total quietly (the backend dates them at the trade). This announces each one once
// per wallet, with the same "+N PTS" burst a closed trade gets.
const BONUSES = [
  ["onboarding", "Onboarding complete · first deposit"],
  ["agentBonus", "Your agent's first trade"],
];
const seenKey = (wallet) => `tb.bonus-seen:${wallet}`;
const readSeen = (wallet) => {
  try {
    return JSON.parse(localStorage.getItem(seenKey(wallet)) ?? "[]");
  } catch {
    return [];
  }
};

export default function BonusWatcher() {
  const { walletConnected, walletAddress } = useTradingSession();
  const wallet = walletConnected && walletAddress ? walletAddress : null;
  const { data } = usePolledData(wallet ? `points:${wallet}` : null, () => fetchPoints(wallet), 15_000);
  useEffect(() => {
    if (!wallet || !data) return;
    const seen = readSeen(wallet);
    const fresh = BONUSES.filter(([id]) => data[id]?.done && !seen.includes(id));
    if (!fresh.length) return;
    try {
      localStorage.setItem(seenKey(wallet), JSON.stringify([...seen, ...fresh.map(([id]) => id)]));
    } catch {
      /* Announced again next time: harmless. */
    }
    // One after the other, so both can be read when they land together. Not cancelled on the next poll: they're marked seen.
    fresh.forEach(([id, label], i) => setTimeout(() => announcePoints({ points: data[id].points, label, counted: true }), 800 + i * 3600));
  }, [wallet, data]);
  return null;
}
