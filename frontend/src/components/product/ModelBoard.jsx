import { Link } from "@tanstack/react-router";

import ModelMark from "./ModelMark";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchLeaderboardModels } from "@/lib/tradrbotApi";
import { AGENT_MODELS } from "@/lib/agents";
import { money, compact } from "@/lib/protocolModel";

const signed = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + "$" + money(Math.abs(v));
const tone = (v) => (v > 0 ? "is-up" : v < 0 ? "is-down" : "");
const pct = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);

/** Models ranked by what the agents running on them made, best first. Same table as the traders above. */
export default function ModelBoard({ window }) {
  const { data } = usePolledData(`lb-models:${window}`, () => fetchLeaderboardModels(window), 30_000);
  const models = (data?.models ?? []).map((m) => ({ ...m, pnl: Number(m.pnl), info: AGENT_MODELS[m.model] ?? AGENT_MODELS.other }));
  if (!models.length) return null;
  const traded = models.filter((m) => m.trades > 0);
  const best = traded[0]?.model;
  const worst = traded.length > 1 ? traded[traded.length - 1].model : null;
  return (
    <section className="tb-card tb-lb-list tb-models-board" aria-label="Models">
      <div className="tb-models-head">
        <h2>By model</h2>
        <Link to="/agents" className="tb-app-link">Launch an agent →</Link>
      </div>
      <table className="tb-table">
        <thead>
          <tr><th>#</th><th>Model</th><th className="is-num is-sorted">Profit</th><th className="is-num">Return</th><th className="is-num">Win rate</th><th className="is-num">Trades</th><th className="is-num">Agents</th></tr>
        </thead>
        <tbody>
          {models.map((m, i) => (
            <tr key={m.model} className={m.trades ? "" : "is-idle"}>
              <td className="tb-lb-place">{m.trades ? i + 1 : "–"}</td>
              <td>
                <span className="tb-models-name">
                  <ModelMark model={m.model} />
                  <b>{m.info.name}</b>
                  <small>{m.info.maker}</small>
                  {m.model === best && <em className="tb-models-tag">Best</em>}
                  {m.model === worst && <em className="tb-models-tag is-worst">Worst</em>}
                </span>
              </td>
              <td className={`is-num tb-pnl is-sorted ${tone(m.pnl)}`}>{m.trades ? signed(m.pnl) : "—"}</td>
              <td className="is-num tb-cell-soft">{m.trades ? pct(m.roi) : "—"}</td>
              <td className="is-num tb-cell-soft">{m.winRate == null ? "—" : `${m.winRate}%`}</td>
              <td className="is-num tb-cell-soft">{m.trades ? `${m.trades} · $${compact(Number(m.volume))}` : "—"}</td>
              <td className="is-num tb-cell-soft">{m.agents}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
