import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Lock, RefreshCw } from "lucide-react";

import { Shell, useProductUI } from "@/components/product/ProductUI";
import { useTradingSession } from "@/hooks/useTradingSession";
import { adminSignIn, fetchAdminMetrics, forgetToken, savedToken, setAdminFeature } from "@/lib/admin";

// The team's dashboard: how much TradrBot makes and where each dollar comes from, users, volume, the money in the
// system, and the launch switches. Only the team's wallets (ADMIN_WALLETS on the indexer) can sign in.

const money = (v, d = 2) => (v == null ? "—" : `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const big = (v) => (v == null ? "—" : Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : Math.abs(v) >= 1e4 ? `$${(v / 1e3).toFixed(1)}K` : money(v));
const num = (v) => (v == null ? "—" : Number(v).toLocaleString("en-US"));
const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
const SOURCE_COLOR = { fees: "#f5c542", activation: "#60a5fa", packs: "#c084fc" };
const PLAIN = {
  fees: ["Trading fees", "1% of every trade that closes, 1.5% on AI agents' trades"],
  activation: ["New accounts", "$1 from each account's first deposit"],
  packs: ["AI trade packs", "People buying trades for their AI agents"],
};
const SWITCHES = [
  ["referrals", "Referrals", "Invite links, the Invite button and referral points"],
  ["nft", "NFTs", "TradrBot NFTs on profiles, the leaderboard and the reveal (they keep minting while off)"],
  ["agents", "Agents", "Launching AI agents, the agents leaderboard and agent points"],
];

export default function Admin() {
  const { walletConnected, account } = useTradingSession();
  const { setModal, notify } = useProductUI();
  const user = account.protocol?.wallet;
  const [token, setToken] = useState(() => savedToken(user));
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [range, setRange] = useState("30d");

  useEffect(() => setToken(savedToken(user)), [user]);
  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    try {
      setData(await fetchAdminMetrics(token, range));
      setError("");
    } catch (e) {
      if (e.status === 401) {
        forgetToken();
        setToken(null);
      }
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }, [token, range]);
  useEffect(() => {
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  async function signIn() {
    setBusy(true);
    setError("");
    try {
      setToken(await adminSignIn(account.wallet));
    } catch (e) {
      setError(e?.code === 4001 || /reject|denied/i.test(e?.message ?? "") ? "Signature cancelled." : e.message);
    } finally {
      setBusy(false);
    }
  }

  async function flip(name, on) {
    try {
      const features = await setAdminFeature(token, name, on);
      setData((d) => ({ ...d, features }));
      notify(`${SWITCHES.find((s) => s[0] === name)[1]} ${on ? "on" : "off"} for everyone.`);
    } catch (e) {
      notify(e.message);
    }
  }

  if (!token) {
    return <Shell dashboard="admin" title="Admin">
      <div className="tb-page tb-page-single">
        <section className="tb-card tb-admin-gate">
          <Lock size={22} />
          <h1>Team only</h1>
          <p>Sign in with a team wallet to see revenue, users and the launch switches. It's a free signature, no gas.</p>
          {!walletConnected
            ? <button type="button" className="tb-app-cta" onClick={() => setModal({ type: "wallet" })}>Connect wallet</button>
            : <button type="button" className="tb-app-cta" onClick={signIn} disabled={busy || !account.wallet}>{busy ? "Sign in your wallet…" : "Sign in as admin"}</button>}
          {error && <p className="tb-invite-error">{error}</p>}
        </section>
      </div>
    </Shell>;
  }

  const r = data?.revenue;
  const u = data?.users;
  const v = data?.volume;
  const m = data?.money;
  const totalSources = r ? r.sources.reduce((s, x) => s + x.usd, 0) : 0;

  return <Shell dashboard="admin" title="Admin">
    <div className="tb-admin">
      <header className="tb-admin-head">
        <div>
          <span className="tb-pill">Team only</span>
          <h1>TradrBot in numbers</h1>
          <p>{data ? `Updated ${new Date(data.at * 1000).toLocaleTimeString()}` : "Loading…"}</p>
        </div>
        <button type="button" className="tb-admin-refresh" onClick={load} disabled={busy}><RefreshCw size={15} className={busy ? "pm-spin" : ""} /> Refresh</button>
      </header>
      {error && <p className="tb-invite-error">{error}</p>}

      {r && <>
        {/* 1. Is everything OK? One sentence. */}
        {(() => {
          const down = (data.services ?? []).filter((x) => !x.ok);
          return <>
            {down.length > 0 && <p className="tb-admin-status is-bad"><i /><span><b>{down.map((x) => x.name).join(", ")}</b> {down.length === 1 ? "has" : "have"} a problem: {down.flatMap((x) => x.problems).slice(0, 2).join(" · ")}</span></p>}
            <p className={`tb-admin-status${m.owedToWinners > 0 ? " is-warn" : ""}`}>
              <i />
              {m.owedToWinners > 0
                ? <span>The pool owes winners <b>{money(m.owedToWinners)}</b>. Losses still pay us now; our share of wins waits in line until that's paid back.</span>
                : <span>All good: the pool can pay every winner, and every trade earns us 1%.</span>}
            </p>
          </>;
        })()}

        {/* 2. The four numbers that matter */}
        <div className="tb-admin-big4">
          <Big label="We made" value={money(r.teamTotal)} sub="all time, before costs" />
          <Big label="We kept" value={money(r.net)} sub="after paying for the AI" tone={r.net >= 0 ? "is-up" : "is-down"} />
          <Big label="People" value={num(u.wallets)} sub={`+${num(u.new24h)} today · ${num(u.active24h)} active today`} />
          <Big label="Traded" value={big(v.total)} sub={`${big(v.last24h)} today`} />
        </div>

        {/* 3. Where the money comes from, in plain words */}
        <section className="tb-card">
          <h2>Where our money comes from</h2>
          <div className="tb-admin-bar" aria-hidden="true">
            {r.sources.map((x) => <i key={x.id} style={{ width: totalSources ? `${(x.usd / totalSources) * 100}%` : "0%", background: SOURCE_COLOR[x.id] }} />)}
          </div>
          <ul className="tb-admin-sources">
            {r.sources.map((x) => (
              <li key={x.id}>
                <i style={{ background: SOURCE_COLOR[x.id] }} />
                <div><b>{PLAIN[x.id][0]}</b><small>{PLAIN[x.id][1]}{x.waiting > 0 ? ` · ${money(x.waiting)} of it still waiting in the payout line` : ""}</small></div>
                <span className="tb-admin-share">{pct(x.usd, totalSources)}</span>
                <strong>{money(x.usd)}</strong>
              </li>
            ))}
            <li className="is-cost">
              <i />
              <div><b>AI costs</b><small>What OpenRouter charges us for the agents' thinking</small></div>
              <span className="tb-admin-share" />
              <strong>−{money(r.costs[0].usd)}</strong>
            </li>
          </ul>
          {r.unclaimed.team > 0 && <p className="tb-admin-note tb-admin-claim">{money(r.unclaimed.team)} of it is waiting in the contract, ready to collect.</p>}
        </section>

        {/* 4. Over time */}
        <section className="tb-card">
          <TimeChart series={data.series} step={data.step} range={range} onRange={setRange} busy={busy} />
        </section>

        {/* 5. The rest, as questions: open the one you care about */}
        <Fold q="What does it cost us?" a={`AI ${money(r.costs[0].usd)} so far. Fee wallets: ${(data.services ?? []).filter((x) => x.sol != null).map((x) => `${x.name.toLowerCase()} ${x.sol.toFixed(4)} SOL`).join(", ") || "—"}.`}>
          <dl className="tb-admin-split">
            <div><dt>AI (OpenRouter)</dt><dd>{money(r.costs[0].usd)}</dd></div>
            {data.ai?.account && <div><dt>Left on the OpenRouter account</dt><dd>{money(data.ai.account.left)}</dd></div>}
          </dl>
          <h3>Gas: the wallets that pay for every transaction</h3>
          <p className="tb-admin-note">People don't pay gas, we do. If one of these runs dry, that part of TradrBot stops.</p>
          <dl className="tb-admin-split">
            {(data.services ?? []).filter((x) => x.sol != null).map((x) => (
              <div key={x.id}><dt>{x.name} <small className="tb-admin-dim">· {x.what}</small></dt><dd className={x.sol < 0.05 ? "is-down" : ""}>{x.sol.toFixed(5)} SOL{x.sol < 0.05 ? " · top up" : ""}</dd></div>
            ))}
          </dl>
          <p className="tb-admin-note">Not counted here: the server, the domain and other fixed costs.</p>
        </Fold>

        <Fold q="Where do people get stuck?" a={frictionLine(data.friction)}>
          <h3>Step by step</h3>
          <Funnel steps={data.friction.steps.map((x) => [x.label, x.n])} />
          <h3>Warning signs</h3>
          <ul className="tb-admin-signals">
            {data.friction.signals.map((x) => (
              <li key={x.label} className={x.n > 0 ? "is-on" : ""}><strong>{num(x.n)}</strong><div><b>{x.label}</b><small>{x.hint}</small></div></li>
            ))}
          </ul>
        </Fold>

        <Fold q="Is anything broken?" a={errorsLine(data)}>
          <ul className="tb-admin-services">
            {(data.services ?? []).map((x) => (
              <li key={x.id} className={x.ok ? "is-ok" : "is-bad"}>
                <i />
                <div><b>{x.name}</b><small>{x.ok ? x.what : x.problems.join(" · ")}</small></div>
                <span>{x.ok ? "OK" : x.up ? "Problem" : "Down"}</span>
              </li>
            ))}
          </ul>
          <h3>AI agent errors</h3>
          <p className="tb-admin-note">{num(data.errors.agents.last24h)} today · {num(data.errors.agents.last7d)} this week · {num(data.errors.agents.total)} all time</p>
          {data.errors.agents.recent.length > 0 && <ul className="tb-admin-errors">
            {data.errors.agents.recent.map((e, i) => <li key={i}><time>{new Date(e.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time><span>{e.model ?? "agent"} · {e.action}</span><p>{e.error || "No message"}</p></li>)}
          </ul>}
        </Fold>

        <Fold q="How do we make money?" a="1% of every trade, $1 per new account, and AI trade packs.">
          <HowWeEarn queue={m.owedToWinners} packs={data.revenue.sources.find((x) => x.id === "packs")} ai={data.ai} />
        </Fold>

        {data.ai && <Fold q="Do we make money on the AI?" a={data.ai.paid > 0 ? `${data.ai.paid >= data.ai.spent ? "Yes" : "No"}: people paid ${money(data.ai.paid)} for trade packs, the AI cost us ${money(data.ai.spent)}.` : `No packs sold yet. The AI has cost us ${money(data.ai.spent)}.`}>
          <AiEconomics ai={data.ai} />
        </Fold>}

        <Fold q="Who is using it?" a={`${num(u.wallets)} accounts, ${num(u.traded)} have traded, ${num(u.active24h)} active today.`}>
          <div className="tb-admin-kpis is-4">
            <Kpi label="Accounts" value={num(u.wallets)} sub={`+${num(u.new24h)} today · +${num(u.new7d)} this week`} />
            <Kpi label="Active" value={num(u.active24h)} sub={`today · ${num(u.active7d)} this week`} />
            <Kpi label="Usernames" value={num(u.usernames)} sub={`${num(u.referrals)} came from an invite`} />
            <Kpi label="One-click trading" value={num(u.sessions.wallets)} sub="accounts that turned it on" />
          </div>
          <h3>From signing up to trading</h3>
          <Funnel steps={[["Connected", u.wallets], ["Deposited", u.deposited], ["Traded", u.traded]]} />
          {u.depositedNoTrade > 0 && <p className="tb-admin-note">{num(u.depositedNoTrade)} deposited but never traded.</p>}
        </Fold>

        <Fold q="What are people trading?" a={`${big(v.total)} in ${num(v.trades)} trades. ${v.byMarket.map((x) => `${x.market} ${big(x.usd)}`).join(", ")}.`}>
          <div className="tb-admin-kpis">
            <Kpi label="All time" value={big(v.total)} sub={`${num(v.trades)} trades · ${num(v.open)} open now`} />
            <Kpi label="Today" value={big(v.last24h)} sub={`this week ${big(v.last7d)}`} />
          </div>
          <h3>By market</h3>
          <Funnel steps={v.byMarket.map((x) => [x.market, x.usd])} format={big} />
          <h3>People vs AI agents</h3>
          <Funnel steps={[["People", v.humans], ["AI agents", v.agents]]} format={big} />
        </Fold>

        <Fold q="Is the pool healthy?" a={m.owedToWinners > 0 ? `No: it owes winners ${money(m.owedToWinners)} and has ${money(m.poolCash)} in cash.` : `Yes: ${money(m.poolCash)} in cash and nobody waiting to be paid.`}>
          <p className="tb-admin-note">{r.pool.note}</p>
          <dl className="tb-admin-split">
            <div><dt>Cash in the pool</dt><dd>{money(m.poolCash)}</dd></div>
            <div><dt>Owed to winners</dt><dd className={m.owedToWinners > 0 ? "is-down" : ""}>{money(m.owedToWinners)}</dd></div>
            <div><dt>Pool result, all time</dt><dd className={r.pool.pnl >= 0 ? "is-up" : "is-down"}>{r.pool.pnl >= 0 ? "+" : "−"}{money(Math.abs(r.pool.pnl))}</dd></div>
          </dl>
          <h3>Where everyone's money is</h3>
          <dl className="tb-admin-split">
            <div><dt>Deposited, all time</dt><dd>{money(m.deposits)}</dd></div>
            <div><dt>Withdrawn, all time</dt><dd>{money(m.withdrawals)}</dd></div>
            <div><dt>In people's accounts</dt><dd>{money(m.userBalances)}</dd></div>
            <div><dt>In open trades</dt><dd>{money(m.inPositions)}</dd></div>
          </dl>
          <h3>Trading fees</h3>
          <dl className="tb-admin-split">
            <div><dt>All fees</dt><dd>{money(r.fees.total)}</dd></div>
            <div><dt>Ours</dt><dd>{money(r.fees.team)}</dd></div>
            <div><dt>Points holders'</dt><dd>{money(r.fees.holders)}</dd></div>
          </dl>
        </Fold>

        <section className="tb-card">
          <h2>Launch switches</h2>
          <p className="tb-admin-note">Turn features on for everyone. No redeploy; it takes up to a minute to reach every screen.</p>
          <ul className="tb-admin-switches">
            {SWITCHES.map(([id, label, detail]) => (
              <li key={id}>
                <div><b>{label}</b><small>{detail}</small></div>
                <button type="button" role="switch" aria-checked={!!data.features?.[id]} className={data.features?.[id] ? "is-on" : ""} onClick={() => flip(id, !data.features?.[id])}>
                  <i />
                  <span>{data.features?.[id] ? "On" : "Off"}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </>}
    </div>
  </Shell>;
}

function Big({ label, value, sub, tone = "" }) {
  return <div className="tb-admin-big"><span>{label}</span><strong className={tone}>{value}</strong><small>{sub}</small></div>;
}

/** A question with its one-line answer; the numbers behind it open below. */
function Fold({ q, a, children }) {
  return <details className="tb-card tb-admin-fold">
    <summary><div><h2>{q}</h2><p>{a}</p></div><ChevronDown size={18} /></summary>
    <div className="tb-admin-fold-body">{children}</div>
  </details>;
}

function Kpi({ label, value, sub }) {
  return <div className="tb-admin-kpi"><span>{label}</span><strong>{value}</strong>{sub && <small>{sub}</small>}</div>;
}

/** Horizontal bars, each against the biggest. */
function Funnel({ steps, format = num }) {
  const max = Math.max(1, ...steps.map(([, n]) => n ?? 0));
  return <ul className="tb-admin-funnel">
    {steps.map(([label, n]) => (
      <li key={label}><span>{label}</span><b style={{ width: `${((n ?? 0) / max) * 100}%` }} /><em>{format(n)}</em></li>
    ))}
  </ul>;
}

const RANGES = [["24h", "Day"], ["7d", "Week"], ["30d", "Month"], ["1y", "Year"], ["all", "All time"]];
const METRICS = [
  ["revenue", "Revenue", (x) => x.revenue, money],
  ["volume", "Volume", (x) => x.volume, big],
  ["newWallets", "New wallets", (x) => x.newWallets, num],
  ["deposits", "Deposits", (x) => x.deposits, big],
  ["trades", "Trades", (x) => x.trades, num],
];
const STACK = [["fees", "Trading fees"], ["activation", "Activation"], ["packs", "Agent packs"]];

/** Bucket label: an hour for the day view, a date otherwise. */
function when(at, step) {
  const d = new Date(at * 1000);
  if (step < 86_400) return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (step >= 2_000_000) return d.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** One metric over the chosen period. Revenue is stacked by source; hover a bar for its numbers. */
function TimeChart({ series, step, range, onRange, busy }) {
  const [metric, setMetric] = useState("revenue");
  const [hover, setHover] = useState(null); // index of the bar under the mouse
  const [, label, value, format] = METRICS.find((x) => x[0] === metric);
  const max = niceMax(Math.max(metric === "revenue" ? 0.01 : 1, ...series.map(value)));
  const total = series.reduce((s, x) => s + value(x), 0);
  const per = step < 86_400 ? "hour" : step < 604_800 ? "day" : step < 2_000_000 ? "week" : "month";
  const ticks = series.length > 1 ? [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (series.length - 1))) : [0];
  const h = hover != null ? series[hover] : null;
  const side = hover == null ? "" : hover > series.length * 0.6 ? " is-left" : "";
  return <div className="tb-admin-daily">
    <div className="tb-admin-chart-head">
      <div className="tb-admin-tabs" role="tablist" aria-label="Metric">
        {METRICS.map(([id, l]) => <button key={id} type="button" role="tab" aria-selected={metric === id} onClick={() => setMetric(id)}>{l}</button>)}
      </div>
      <div className="tb-admin-range" role="tablist" aria-label="Period">
        {RANGES.map(([id, l]) => <button key={id} type="button" role="tab" aria-selected={range === id} onClick={() => onRange(id)} disabled={busy && range !== id}>{l}</button>)}
      </div>
    </div>
    <p className="tb-admin-total"><strong>{format(total)}</strong> <span>{label.toLowerCase()} · by {per}</span></p>
    <div className="tb-admin-plot">
      <div className="tb-admin-yaxis" aria-hidden="true">
        {[1, 0.5, 0].map((f) => <div key={f}><span>{format(max * f)}</span></div>)}
      </div>
      <div className="tb-admin-bars" style={{ gridTemplateColumns: `repeat(${series.length}, minmax(0, 1fr))` }} onMouseLeave={() => setHover(null)}>
        {series.map((x, i) => (
          <div key={x.at} className={`tb-admin-day${hover === i ? " is-hover" : ""}${hover != null && hover !== i ? " is-dim" : ""}`} onMouseEnter={() => setHover(i)}>
            {metric === "revenue"
              ? [...STACK].reverse().map(([k]) => x[k] > 0 && <i key={k} style={{ height: `${(x[k] / max) * 100}%`, background: SOURCE_COLOR[k] }} />)
              : value(x) > 0 && <i style={{ height: `${(value(x) / max) * 100}%`, background: SOURCE_COLOR.fees }} />}
          </div>
        ))}
        {h && <div className={`tb-admin-tip${side}`} style={{ left: `${((hover + (side ? 0 : 1)) / series.length) * 100}%` }}>
          <span>{when(h.at, step)}</span>
          <strong>{format(value(h))}{metric === "revenue" ? "" : ` ${label.toLowerCase()}`}</strong>
          {metric === "revenue" && STACK.map(([k, l]) => <em key={k}><i style={{ background: SOURCE_COLOR[k] }} />{l}<b>{money(h[k])}</b></em>)}
        </div>}
      </div>
    </div>
    <div className="tb-admin-axis">{ticks.map((i, n) => <span key={n}>{n === ticks.length - 1 && series.length > 1 ? "now" : series[i] && when(series[i].at, step)}</span>)}</div>
    {metric === "revenue" && <div className="tb-admin-legend">
      {STACK.map(([k, l]) => <span key={k}><i style={{ background: SOURCE_COLOR[k] }} /> {l}</span>)}
    </div>}
  </div>;
}

/** A round top for the y axis (1, 2, 2.5 or 5 times a power of ten), so the grid labels read cleanly. */
function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= v) ?? v;
}

/**
 * How TradrBot makes money, in plain words, straight from Exchange.sol (_settleLoss, _payWin, _deposit, pushStakerFees).
 * One thing decides what trading pays us: whether the pool owes winners (the payout queue).
 */
function HowWeEarn({ queue, packs, ai }) {
  const queued = queue > 0;
  return <div className="tb-admin-how">
    <p className="tb-admin-note">Every trade is against the pool. What we earn depends on one thing: does the pool owe money to winners?</p>
    <p className={`tb-admin-now${queued ? " is-queue" : ""}`}>
      <i />
      {queued
        ? <>Right now: <b>yes, {money(queue)}</b>. Losses still pay us; our share of wins waits in line.</>
        : <>Right now: <b>no</b>. Every closed trade earns us 1% (1.5% if an AI agent opened it).</>}
    </p>

    <div className="tb-admin-how-grid">
      <div className={queued ? "is-dim" : ""}>
        <span className="tb-pill">Pool is healthy</span>
        <h3>We earn 1% of every trade</h3>
        <p>Each close pays a 2% fee: <b>half for us, half for points holders</b>. Win or lose, we earn the same. We live on volume, not on people losing.</p>
        <table className="tb-admin-table">
          <thead><tr><th /><th>Us</th><th>Holders</th><th>Pool</th></tr></thead>
          <tbody>
            <tr><td>Someone loses $1,000</td><td><b>+$10</b></td><td>+$10</td><td>+$980</td></tr>
            <tr><td>Someone wins $1,000</td><td><b>+$10</b></td><td>+$10</td><td>−$1,000</td></tr>
          </tbody>
        </table>
      </div>
      <div className={queued ? "" : "is-dim"}>
        <span className="tb-pill">Pool owes winners</span>
        <h3>We still earn 1%, part of it later</h3>
        <p>When the pool runs out of cash, winners wait in line to get paid. Until the line is empty:</p>
        <ul>
          <li><b>Someone loses:</b> the 2% fee is charged as usual (1% us, 1% holders). The other 98% pays the people in line.</li>
          <li><b>Someone wins:</b> they join the line for 98%. Our 1% joins the line too and is paid as it clears; the holders' 1% stays in the pool.</li>
        </ul>
        <p className="tb-admin-example">Still, keep the pool healthy: every liquidation the liquidator misses can push it into debt.</p>
      </div>
    </div>

    <div className="tb-admin-how-grid">
      <div>
        <span className="tb-pill">Always ours</span>
        <ul>
          <li><b>$1 per new wallet</b>, taken from the first deposit.</li>
          <li><b>Agent trade packs</b> ($2 = 5, $5 = 15, $10 = 35 trades), minus the AI's cost ({ai?.perDecision != null ? `${money(ai.perDecision, 4)} per decision` : "about $0.005 per decision"}).{packs ? ` ${money(packs.usd)} so far.` : ""}</li>
        </ul>
      </div>
      <div>
        <span className="tb-pill">Never ours</span>
        <ul>
          <li><b>The pool's money.</b> It pays future winners; it can't be withdrawn.</li>
          <li><b>Pool above $5M</b> goes to points holders.</li>
        </ul>
      </div>
    </div>

    <p className="tb-admin-idea"><b>AI agents pay more:</b> positions opened by an agent pay a 3% fee instead of 2% (1.5% us, 1.5% holders). People's own trades always pay 2%.</p>
  </div>;
}

/** What users paid for the AI (trade packs) against what OpenRouter charged us. */
function AiEconomics({ ai }) {
  const margin = ai.paid - ai.spent;
  const unlogged = ai.account ? ai.account.spent - ai.logged : null;
  const used = Math.max(1, ai.paid, ai.spent);
  return <div>
    <p className="tb-admin-note">Trade packs are the money meant for the AI. OpenRouter is what the AI actually costs us.</p>
    <div className="tb-admin-kpis is-4">
      <Kpi label="Paid by users (packs)" value={money(ai.paid)} sub={`${num(ai.tradesSold)} trades sold`} />
      <Kpi label="Spent on OpenRouter" value={money(ai.spent, 4)} sub={ai.account ? "whole account, from OpenRouter" : "logged decisions (no account read)"} />
      <Kpi label="AI margin" value={<span className={margin >= 0 ? "is-up" : "is-down"}>{margin >= 0 ? "+" : "−"}{money(Math.abs(margin))}</span>} sub={ai.paid > 0 ? `${Math.round((margin / ai.paid) * 100)}% of what users paid` : "no packs sold yet"} />
      <Kpi label="OpenRouter balance" value={ai.account ? money(ai.account.left) : "—"} sub={ai.account ? `of ${money(ai.account.credits)} loaded` : "set OPENROUTER_API_KEY"} />
    </div>
    <h3>Paid vs spent</h3>
    <ul className="tb-admin-funnel">
      <li><span>Paid</span><b style={{ width: `${(ai.paid / used) * 100}%` }} /><em>{money(ai.paid)}</em></li>
      <li><span>Spent</span><b style={{ width: `${(ai.spent / used) * 100}%`, background: "var(--theme-negative)" }} /><em>{money(ai.spent, 2)}</em></li>
    </ul>
    <h3>Per unit</h3>
    <dl className="tb-admin-split">
      <div><dt>We charge per trade</dt><dd>{ai.pricePerTrade == null ? "—" : money(ai.pricePerTrade, 3)}</dd></div>
      <div><dt>AI cost per trade (logged)</dt><dd>{ai.perTrade == null ? "—" : money(ai.perTrade, 4)}</dd></div>
      <div><dt>AI cost per decision (logged)</dt><dd>{ai.perDecision == null ? "—" : money(ai.perDecision, 4)} · {num(ai.decisions)} decisions</dd></div>
      <div><dt>Trades used / still owed</dt><dd>{num(ai.tradesUsed)} used · {num(ai.tradesLeft.paid)} paid + {num(ai.tradesLeft.free)} free left</dd></div>
      {unlogged != null && <div><dt>Spent but not logged</dt><dd title="Setup tests, failed calls, retries">{money(unlogged, 4)}</dd></div>}
    </dl>
  </div>;
}

function frictionLine(f) {
  if (!f) return "";
  const worst = [...f.signals].sort((a, b) => b.n - a.n)[0];
  const first = f.steps[0]?.n ?? 0;
  const traded = f.steps.find((x) => x.label === "Made a first trade")?.n ?? 0;
  return `${traded} of ${first} who deposited made a trade.${worst?.n ? ` Biggest warning: ${worst.label.toLowerCase()} (${worst.n}).` : " No warning signs."}`;
}

function errorsLine(data) {
  const down = (data.services ?? []).filter((x) => !x.ok);
  const errs = data.errors?.agents?.last24h ?? 0;
  if (!down.length && !errs) return "No: every service is up and no agent errors today.";
  return [down.length ? `${down.map((x) => x.name).join(", ")} ${down.length === 1 ? "needs" : "need"} attention` : "", errs ? `${errs} agent errors today` : ""].filter(Boolean).join(" · ") + ".";
}
