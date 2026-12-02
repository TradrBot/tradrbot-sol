import { AgentBadge, useAgentKeys } from '@/components/product/AgentBadge';

function fmtPrice(p) {
  if (p >= 1000) return p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (p >= 1) return p.toFixed(2);
  return p.toFixed(4);
}
const usd = (n) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (t) => {
  const d = new Date(t);
  return { day: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), time: d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }) };
};

/** Closed trades: when, market, side, size in USD, entry → exit, realized PnL. Styles in tradrbot-app.css (.tb-table). */
export default function TradeHistoryTab({ history }) {
  const agents = useAgentKeys();
  if (history.length === 0) return <div className="tb-table-empty">No trade history yet.</div>;
  return (
    <table className="tb-table">
      <thead>
        <tr>
          <th>Time</th>
          <th>Market</th>
          <th>Side</th>
          <th className="is-num">Size</th>
          <th className="is-num">Entry</th>
          <th className="is-num">Exit</th>
          <th className="is-num">Realized PnL</th>
          <th className="is-num">Points</th>
        </tr>
      </thead>
      <tbody>
        {history.map((h) => {
          const up = h.pnl >= 0;
          const t = when(h.time);
          return (
            <tr key={h.id}>
              <td className="tb-cell-time"><span>{t.day}</span> {t.time}</td>
              <td className="tb-cell-market">{h.symbol.replace('-PERP', '')}<small>-PERP</small>{h.reason === 'liquidation' && <em className="tb-tag is-warn">Liquidated</em>}<AgentBadge signer={h.signer} agents={agents} /></td>
              <td><span className={`tb-side is-${h.side}`}>{h.side === 'long' ? 'Long' : 'Short'}</span></td>
              <td className="is-num">{h.notional ? usd(h.notional) : h.size.toFixed(4)}</td>
              <td className="is-num tb-cell-soft">{fmtPrice(h.entry)}</td>
              <td className="is-num tb-cell-soft">{fmtPrice(h.exit)}</td>
              <td className={`is-num tb-pnl ${up ? 'is-up' : 'is-down'}`}>{up ? '+' : '−'}{usd(h.pnl)}</td>
              <td className={`is-num tb-cell-pts${Number(h.points) > 0 ? '' : ' is-zero'}`}>{h.points == null ? '—' : `+${Number(h.points).toLocaleString('en-US')}`}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
