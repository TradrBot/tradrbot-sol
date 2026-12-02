import { useId, useMemo, useState } from "react";
import { AgentBadge, useAgentKeys } from "./AgentBadge";
import { TradeLeaderboard } from "./TradeViews";
import TradeHistoryTab from "@/components/trading/TradeHistoryTab";

// Status (relayer, feed, session) is left out: problems already show where they matter, on the ticket.
const VIEWS = ["Positions", "History", "Top 24h"];

export default function SimplePositions({
  positions,
  onClose,
  history: activity,
  unrealizedPnL,
  tape,
  detailedPositions,
}) {
  const [tab, setTab] = useState("Positions");
  // The account history also lists deposits and withdrawals; this tab shows closed trades only.
  const history = useMemo(
    () => activity
      .filter((item) => item.reason === "close" || item.reason === "liquidation")
      .map((item) => ({ ...item, size: item.entry ? item.notional / item.entry : 0 })),
    [activity],
  );
  const id = useId();
  const pnlUp = unrealizedPnL >= 0;
  const selectWithKeyboard = (event) => {
    const index = VIEWS.indexOf(tab);
    const next = event.key === "ArrowRight" ? (index + 1) % VIEWS.length
      : event.key === "ArrowLeft" ? (index + VIEWS.length - 1) % VIEWS.length
      : event.key === "Home" ? 0 : event.key === "End" ? VIEWS.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setTab(VIEWS[next]);
    event.currentTarget.querySelectorAll('[role="tab"]')[next].focus();
  };
  return (
    <div className="hm-panel hm-positions-panel">
      <div
        className="tb-panel-head px-4 py-2.5 flex items-center justify-between flex-wrap gap-2"
      >
        <div className="pd-trade-tabs" role="tablist" aria-label="Trade views" onKeyDown={selectWithKeyboard}>
          {VIEWS.map((view) => (
            <button key={view} role="tab" id={`${id}-${view}`} aria-controls={`${id}-content`}
              aria-selected={tab === view} tabIndex={tab === view ? 0 : -1}
              onClick={() => setTab(view)}>
              {view}{view === "Positions" && positions.length > 0 ? ` (${positions.length})`
                : view === "History" && history.length > 0 ? ` (${history.length})` : ""}
            </button>
          ))}
        </div>
        {tape}
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] font-medium" style={{ color: "var(--terminal-secondary)" }}>
            Unrealized PnL
          </span>
          <span
            className="text-[12px] font-mono font-bold tabular-nums"
            style={{ color: pnlUp ? "var(--terminal-up)" : "var(--terminal-down)" }}
          >
            {pnlUp ? "+" : "-"}${fmt(Math.abs(unrealizedPnL))}
          </span>
        </div>
      </div>
      <div className="overflow-auto hm-scroll" style={{ maxHeight: 250 }}
        role="tabpanel" id={`${id}-content`} aria-labelledby={`${id}-${tab}`} tabIndex={0}>
        {tab === "Positions" && (detailedPositions || (
          <PositionsTable positions={positions} onClose={onClose} />
        ))}
        {tab === "History" && <TradeHistoryTab history={history} />}
        {tab === "Top 24h" && <TradeLeaderboard />}
      </div>
    </div>
  );
}

function fmtPrice(p) {
  if (p >= 1000)
    return p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (p >= 1) return p.toFixed(2);
  return p.toFixed(4);
}
function fmt(n, d = 2) {
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

// Mark, net PnL and liquidation come from the indexer (GET /api/positions), refreshed with every account poll.
// Styles in tradrbot-app.css (.tb-table).
function PositionsTable({ positions, onClose }) {
  const agents = useAgentKeys();
  if (positions.length === 0) return <div className="tb-table-empty">No open positions.</div>;
  const usd = (n) => `$${fmt(Math.abs(n))}`;
  return (
    <table className="tb-table">
      <thead>
        <tr>
          <th>Market</th>
          <th>Side</th>
          <th className="is-num">Size</th>
          <th className="is-num">Entry</th>
          <th className="is-num">Mark</th>
          <th className="is-num">Liq. price</th>
          <th className="is-num">PnL (ROE)</th>
          <th aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {positions.map((p) => {
          const mark = Number.isFinite(p.mark) ? p.mark : null;
          const pnl = mark == null ? null : p.pnl;
          const roe = pnl == null ? null : (pnl / p.margin) * 100;
          const up = (pnl ?? 0) >= 0;
          const liquidatable = p.liquidatable ?? (mark != null && (p.side === "long" ? mark <= p.liq : mark >= p.liq));
          return (
            <tr key={p.id}>
              <td className="tb-cell-market">{p.symbol.replace("-PERP", "")}<small>-PERP</small><em className="tb-tag">{p.leverage}×</em><AgentBadge signer={p.signer} agents={agents} /></td>
              <td><span className={`tb-side is-${p.side}`}>{p.side === "long" ? "Long" : "Short"}</span></td>
              <td className="is-num">{usd(p.notional)}</td>
              <td className="is-num tb-cell-soft">{fmtPrice(p.entry)}</td>
              <td className="is-num">{mark == null ? "—" : fmtPrice(mark)}</td>
              <td className="is-num tb-cell-soft">{fmtPrice(p.liq)}</td>
              <td className={`is-num tb-pnl ${pnl == null ? "" : up ? "is-up" : "is-down"}`}>
                {pnl == null ? "—" : <>{up ? "+" : "−"}{usd(pnl)}<small>{`${up ? "+" : ""}${roe.toFixed(1)}%`}</small></>}
              </td>
              <td className="is-num">
                <button
                  type="button"
                  className="tb-table-btn"
                  onClick={() => onClose(p.id)}
                  disabled={liquidatable}
                  title={liquidatable ? "Past liquidation: the liquidator closes it" : undefined}
                >
                  {liquidatable ? "Liquidating" : "Close"}
                </button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
