import { Link } from "@tanstack/react-router";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchLeaderboardAccounts } from "@/lib/tradrbotApi";
import { money } from "@/lib/protocolModel";
import BotAvatar from "./BotAvatar";

const shortAddress = (value) => (value ? `${value.slice(0, 6)}…${value.slice(-4)}` : "");
const signed = (n) => `${n >= 0 ? "+" : "−"}$${money(Math.abs(n))}`;

// Today's best five accounts by profit (GET /api/leaderboard/accounts, last 24h), with their TradrBot.
export function TradeLeaderboard() {
  const { data, error } = usePolledData("leaderboard-24h", () => fetchLeaderboardAccounts({ window: "24h" }), 30_000);
  const leaders = (data?.accounts ?? []).slice(0, 5);
  return (
    <div className="tb-top24">
      <div className="tb-top24-head">
        <span>Best traders in the last 24 hours</span>
        <Link to="/leaderboard">See the full leaderboard →</Link>
      </div>
      {leaders.length > 0 && (
        <ol>
          {leaders.map((trader) => {
            const pnl = Number(trader.pnl);
            return (
              <li key={trader.user}>
                <span className="tb-top24-rank">{trader.rank}</span>
                <Link to="/u/$username" params={{ username: trader.username || trader.user }} className="tb-top24-who">
                  <BotAvatar address={trader.user} className="tb-top24-bot" />
                  <b>{trader.username || shortAddress(trader.user)}</b>
                </Link>
                <span className="tb-top24-trades">{trader.trades} trade{trader.trades === 1 ? "" : "s"}</span>
                <strong className={pnl >= 0 ? "is-up" : "is-down"}>{signed(pnl)}</strong>
              </li>
            );
          })}
        </ol>
      )}
      {!leaders.length && (
        <div className="pm-empty">{error ? "The leaderboard is loading slowly. Try again in a moment." : data ? "No trades in the last 24 hours yet." : "Loading…"}</div>
      )}
    </div>
  );
}
