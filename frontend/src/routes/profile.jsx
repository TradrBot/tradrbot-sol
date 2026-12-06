import { useEffect, useState } from "react";
import BotAvatar from "@/components/product/BotAvatar";
import { useParams, Link } from "@tanstack/react-router";
import { useTradingSession } from "@/hooks/useTradingSession";
import { Shell, Panel, FilterSelect, useProductUI } from "@/components/product/ProductUI";
import { StatRows } from "@/components/product/DashboardChart";
import { API_WINDOW, isAddress, pnlChartSeries, shortAddress, tradeSummary } from "@/lib/dashboardData";
import PortfolioDetails from "@/components/product/PortfolioDetails";
import NftButton from "@/components/product/BotCard";
import { ChartTools, SnapshotChart } from "@/components/product/DashboardTools";
import { money, compact } from "@/lib/protocolModel";
import { API_URL, requestJson } from "@/lib/backend";
import { fetchPnlSeries, fetchProfile, fetchProfileByUsername } from "@/lib/tradrbotApi";

// /portfolio (the connected wallet) and /u/:username (anyone). Every number comes from the indexer API.
const HISTORY_PAGES = 10;

// /u/:name -> { user, username }. A name nobody owns is "not found", unless it is a wallet address.
async function resolveProfile(name) {
  if (isAddress(name)) {
    const profile = await fetchProfile(name).catch(() => null);
    return { user: name, username: profile?.username ?? null };
  }
  try {
    const profile = await fetchProfileByUsername(name);
    return { user: profile.wallet, username: profile.username };
  } catch (error) {
    if (error.code === "PROFILE_NOT_FOUND" || error.status === 404) return null;
    throw error;
  }
}

async function loadPublicAccount(user) {
  const get = (path) => requestJson(`${API_URL}${path}`);
  const [account, positions] = await Promise.all([get(`/api/account/${user}`), get(`/api/positions/${user}`)]);
  const history = [];
  let cursor = null;
  for (let page = 0; page < HISTORY_PAGES; page++) {
    const body = await get(`/api/history/${user}${cursor ? `?cursor=${cursor}` : ""}`);
    history.push(...body.items);
    if (!body.next) break;
    cursor = body.next;
  }
  return { account, positions, history };
}

function badgesFor({ trades, staked, liquidations }) {
  return [
    trades > 0 && "↗ FIRST TRADE",
    staked > 0 && "◆ STAKER",
    liquidations > 0 && "✦ SURVIVOR",
  ].filter(Boolean);
}

export default function Profile() {
  const { username } = useParams({ strict: false });
  const { account, walletAddress, username: ownUsername, setUsername: setOwnUsername } = useTradingSession();
  const { setModal } = useProductUI();
  const [paused, setPaused] = useState(false);
  const [range, setRange] = useState("all");
  const [chartMetric, setChartMetric] = useState("equity");
  const me = walletAddress ?? null;


  // /u/:username -> wallet.
  const [resolved, setResolved] = useState({ name: null, status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!username) return;
    let live = true;
    setResolved({ name: username, status: "loading" });
    resolveProfile(username)
      .then((found) => live && setResolved(found ? { name: username, status: "ready", ...found } : { name: username, status: "notfound" }))
      .catch((error) => live && setResolved({ name: username, status: "error", error: error.message }));
    return () => { live = false; };
  }, [username, attempt]);
  const resolving = username && (resolved.name !== username || resolved.status === "loading");
  const publicUser = username && resolved.name === username && resolved.status === "ready" ? resolved.user : null;
  const isPublic = !!username && publicUser !== me;

  // Public account: stats, open positions and closed history.
  const [remote, setRemote] = useState({ user: null });
  useEffect(() => {
    if (!isPublic || !publicUser) return;
    let live = true;
    loadPublicAccount(publicUser)
      .then((data) => live && setRemote({ user: publicUser, ...data }))
      .catch((error) => live && setRemote({ user: publicUser, error: error.message }));
    return () => { live = false; };
  }, [isPublic, publicUser, attempt]);

  // Equity / realized PnL over time (GET /api/pnl/:user). Reloads after each new trade or transfer on the own account.
  const chartUser = isPublic ? publicUser : me;
  const apiWindow = API_WINDOW[range] ?? "all";
  const [pnl, setPnl] = useState({ key: null });
  const pnlKey = chartUser ? `${chartUser}:${apiWindow}` : null;
  const ownEvents = isPublic ? 0 : account.history.length;
  useEffect(() => {
    if (!pnlKey) return;
    let live = true;
    fetchPnlSeries(chartUser, apiWindow)
      .then((data) => live && setPnl({ key: pnlKey, data }))
      .catch((error) => live && setPnl({ key: pnlKey, error: error.message }));
    return () => { live = false; };
  }, [pnlKey, chartUser, apiWindow, ownEvents]);

  if (username && resolved.name === username && resolved.status === "notfound")
    return (
      <Shell title="Profile not found." subtitle={`No TradrBot profile uses the name “${username}”.`}>
        <Link className="luna-btn pm-back" to="/leaderboard">Back to leaderboard</Link>
      </Shell>
    );
  if (username && resolved.name === username && resolved.status === "error")
    return (
      <Shell title="Profile unavailable." subtitle={`The profile could not be loaded. ${resolved.error}`}>
        <button className="luna-btn" onClick={() => setAttempt(attempt + 1)}>Retry</button>{" "}
        <Link className="luna-btn pm-back" to="/leaderboard">Back to leaderboard</Link>
      </Shell>
    );
  if (resolving || (isPublic && remote.user !== publicUser))
    return <Shell title="Loading profile…" subtitle={username}><div className="pm-empty">Loading on-chain account…</div></Shell>;
  if (isPublic && remote.error)
    return (
      <Shell title="Profile unavailable." subtitle={`The account could not be loaded. ${remote.error}`}>
        <button className="luna-btn" onClick={() => setAttempt(attempt + 1)}>Retry</button>{" "}
        <Link className="luna-btn pm-back" to="/leaderboard">Back to leaderboard</Link>
      </Shell>
    );

  // One shape for both views, built from real data only.
  let view;
  if (isPublic) {
    const { account: a, positions, history } = remote;
    const summary = tradeSummary(history);
    const openPnl = positions.reduce((s, p) => s + Number(p.pnl ?? 0), 0);
    const openMargin = positions.reduce((s, p) => s + Number(p.margin), 0);
    const realized = Number(a.stats.realizedPnl);
    const closed = a.stats.trades - a.stats.open;
    view = {
      name: resolved.username || shortAddress(publicUser), summary, realized, openPnl,
      result: realized + openPnl,
      kpis: {
        balance: Number(a.balance) + openMargin + openPnl,
        volume: Number(a.stats.volume),
        trades: closed,
        wins: a.stats.wins,
      },
      badges: badgesFor({ trades: a.stats.trades, staked: Number(a.staking?.staked ?? 0), liquidations: a.stats.liquidations }),
      stats: [
        ["Equity", "$" + money(Number(a.balance) + openMargin + openPnl)],
        ["Available to trade", "$" + money(Number(a.balance))],
        ["Open PnL (est.)", "$" + money(openPnl), openPnl >= 0 ? "up" : "down"],
        ["Open notional", "$" + compact(positions.reduce((s, p) => s + Number(p.margin) * p.leverage, 0))],
        ["Margin in use", "$" + money(openMargin)],
        ["Historical PnL", "$" + money(realized), realized >= 0 ? "up" : "down"],
        ["Volume", "$" + compact(Number(a.stats.volume))],
        ["Closed trades", String(closed)],
        ["Win rate", closed ? ((a.stats.wins / closed) * 100).toFixed(0) + "%" : "–"],
        ["Liquidations", String(a.stats.liquidations)],
        ["Average leverage", summary.avgLeverage == null ? "–" : money(summary.avgLeverage, 0) + "×"],
      ],
    };
  } else {
    const summary = tradeSummary(account.history);
    const trades = account.history.filter((p) => p.type === "close" || p.type === "liquidation");
    view = {
      name: ownUsername || (me ? shortAddress(me) : "Profile"), summary, realized: summary.realized, openPnl: account.unrealizedPnL,
      result: summary.realized + account.unrealizedPnL,
      kpis: {
        balance: account.totalEquity,
        volume: [...account.positions, ...trades].reduce((s, p) => s + p.notional, 0),
        trades: summary.trades,
        wins: summary.wins,
      },
      badges: badgesFor({ trades: summary.trades + account.positions.length, staked: account.staked, liquidations: summary.liquidations }),
      stats: [
        ["Equity", "$" + money(account.totalEquity)],
        ["Available to trade", "$" + money(account.availableMargin)],
        ["Open PnL", "$" + money(account.unrealizedPnL), account.unrealizedPnL >= 0 ? "up" : "down"],
        ["Open notional", "$" + compact(account.positions.reduce((s, p) => s + p.notional, 0))],
        ["Margin in use", "$" + money(account.usedMargin)],
        ["Historical PnL", "$" + money(summary.realized), summary.realized >= 0 ? "up" : "down"],
        ["Volume", "$" + compact([...account.positions, ...trades].reduce((s, p) => s + p.notional, 0))],
        ["Closed trades", String(summary.trades)],
        ["Win rate", summary.trades ? ((summary.wins / summary.trades) * 100).toFixed(0) + "%" : "–"],
        ["Liquidations", String(summary.liquidations)],
        ["Average leverage", summary.avgLeverage == null ? "–" : money(summary.avgLeverage, 0) + "×"],
      ],
    };
  }
  const { name, result } = view;
  // For the share card: the margin behind every trade (closed and open), the base of the % return, and the best trade.
  const staked = [...(isPublic ? remote.history : account.history).filter((t) => t.type === "close" || t.type === "liquidation"), ...(isPublic ? remote.positions : account.positions)].reduce((s, t) => s + Number(t.margin ?? 0), 0);
  const best = view.summary.best[0];
  const signed = (v) => `${v >= 0 ? "+" : "−"}$${money(Math.abs(v))}`;
  const pctOf = (x, base) => `${((x / base) * 100).toFixed(x / base >= 1 ? 0 : 1)}%`;
  const chartKey = chartMetric === "equity" ? "equity" : "realizedPnl";
  const pnlFresh = pnl.key === pnlKey;
  const series = pnlFresh && pnl.data ? pnlChartSeries(pnl.data, chartKey) : [];
  const chartEmpty = !chartUser
    ? "Connect your wallet to see your performance."
    : !pnlFresh
      ? "Loading performance…"
      : pnl.error
        ? `Performance could not be loaded. ${pnl.error}`
        : "No trades or transfers in this period yet.";

  const profileActions = (
    <div className="pm-row-actions">
      {!isPublic && me && (
        <button className="luna-btn" onClick={() => setModal({ type: "username", onSaved: (saved) => setOwnUsername(saved.username) })}>
          {ownUsername ? "Edit username" : "Claim username"}
        </button>
      )}
      {(isPublic || me) && <button
        className="luna-btn luna-btn-active"
        onClick={() =>
          setModal({
            type: "share",
            data: {
              title: name,
              address: isPublic ? publicUser : me,
              nameable: true,
              // Every number is the account's real one; the card only lets people pick which ones to show.
              headlines: [
                { id: "pnl", label: "PnL ($)", value: signed(result), tone: result >= 0 ? "up" : "down", detail: "Net PnL · all time" },
                ...(staked > 0 ? [{ id: "roi", label: "PnL (%)", value: `${result >= 0 ? "+" : "−"}${pctOf(Math.abs(result), staked)}`, tone: result >= 0 ? "up" : "down", detail: "Return on margin · all time" }] : []),
                ...(best ? [{ id: "best", label: "Best trade", value: signed(Number(best.pnl)), tone: Number(best.pnl) >= 0 ? "up" : "down", detail: ["Best trade", best.market, best.side, Number(best.leverage) ? `${Number(best.leverage)}×` : ""].filter(Boolean).join(" · ") }] : []),
                { id: "volume", label: "Volume", value: `$${compact(view.kpis.volume)}`, tone: "flat", detail: "Volume traded · all time" },
              ],
              chips: [
                { id: "trades", label: "Trades", value: String(view.kpis.trades) },
                { id: "winrate", label: "Win rate", value: view.kpis.trades ? `${Math.round((view.kpis.wins / view.kpis.trades) * 100)}%` : "–" },
                { id: "volume", label: "Volume", value: `$${compact(view.kpis.volume)}` },
                ...(staked > 0 ? [{ id: "roi", label: "Return", value: `${result >= 0 ? "+" : "−"}${pctOf(Math.abs(result), staked)}` }] : []),
                ...(view.summary.avgLeverage != null ? [{ id: "lev", label: "Avg leverage", value: `${Math.round(view.summary.avgLeverage)}×` }] : []),
              ],
              defaultChips: ["points", "trades", "volume"],
            },
          })
        }
      >
        Share profile ↗
      </button>}
    </div>
  );
  return (
    <Shell
      dashboard="portfolio"
      title={isPublic ? name : "Profile"}
      kicker="PROFILE"
      subtitle={isPublic ? `${shortAddress(publicUser)} · On-chain account on Solana` : "Your account, trades and transfers."}

    >
      <div className="tb-profile">
        <section className="tb-profile-head">
          <BotAvatar className="tb-profile-avatar" address={isPublic ? publicUser : me} />
          <div>
            <h1>{isPublic ? name : ownUsername ? `@${ownUsername}` : me ? shortAddress(me) : "Not connected"}</h1>
            <p>{isPublic ? shortAddress(publicUser) : me ? (ownUsername ? shortAddress(me) : "No username yet") : "Connect your wallet to see your profile."}</p>
          </div>
          {!isPublic && ownUsername && (
            <Link className="tb-profile-link" to="/u/$username" params={{ username: ownUsername }}>Public profile ↗</Link>
          )}
          <NftButton address={isPublic ? publicUser : me} mine={!isPublic} />
          {profileActions}
        </section>

        <section className="tb-kpis" aria-label="Summary">
          <div>
            <span>Balance</span>
            <strong>${money(view.kpis.balance)}</strong>
          </div>
          <div>
            <span>Profit / loss</span>
            <strong className={result >= 0 ? "pm-up" : "pm-down"}>{result >= 0 ? "+" : "−"}${money(Math.abs(result))}</strong>
            <small>{view.openPnl ? `${view.openPnl >= 0 ? "+" : "−"}$${money(Math.abs(view.openPnl))} in open trades` : "All time"}</small>
          </div>
          <div>
            <span>Trades</span>
            <strong>{view.kpis.trades}</strong>
            <small>{view.kpis.trades ? `${Math.round((view.kpis.wins / view.kpis.trades) * 100)}% won` : "None closed yet"}</small>
          </div>
          <div>
            <span>Volume</span>
            <strong>${compact(view.kpis.volume)}</strong>
          </div>
        </section>

        <Panel
          title="Performance"
          className="pm-chart-panel"
          aside={
            <div className="pm-panel-actions">
              <FilterSelect label="Profile chart metric" value={chartMetric} onChange={setChartMetric} items={[["equity", "Balance"], ["trading", "Profit / loss"]]} />
              <ChartTools label="Profile chart range" range={range} onRange={setRange} paused={paused} onPause={setPaused} ranges={[["1d", "1D"], ["7d", "7D"], ["30d", "30D"], ["all", "ALL"]]} />
            </div>
          }
        >
          <SnapshotChart
            paused={paused}
            series={[{ name: chartMetric === "equity" ? "Balance" : "Profit / loss", data: series, fill: true }]}
            height={300}
            empty={chartEmpty}
            label={`${isPublic ? name : "Your"} ${chartMetric === "equity" ? "balance (net deposits + realized PnL)" : "realized PnL"} over time`}
          />
        </Panel>

        <details className="tb-more-stats">
          <summary>All stats</summary>
          <StatRows rows={[...view.stats, ["Leaderboard badges", String(view.badges.length)]]} />
          <div className="pm-badges">
            {view.badges.length ? view.badges.map((badge) => <span key={badge}>{badge}</span>) : <span>No badges yet</span>}
          </div>
        </details>
      </div>
      {isPublic ? (
        <Panel title="Best trades">
          <div className="pm-table-scroll">
            <table className="pm-table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th>Direction</th>
                  <th>Leverage</th>
                  <th>Margin</th>
                  <th>Entry → exit</th>
                  <th>PnL</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {view.summary.best.map((t) => {
                  const p = Number(t.pnl);
                  return (
                    <tr key={t.id}>
                      <td>{t.market}</td>
                      <td>{t.side === "long" ? "Long" : "Short"}</td>
                      <td>{t.leverage}×</td>
                      <td>${money(Number(t.margin))}</td>
                      <td>{money(Number(t.entryPrice))} → {money(Number(t.exitPrice))}</td>
                      <td className={p >= 0 ? "pm-up" : "pm-down"}>{p >= 0 ? "+" : "−"}${money(Math.abs(p))}</td>
                      <td>{t.type === "liquidation" ? "Liquidated" : "Closed"} · {new Date(t.at * 1000).toLocaleDateString()}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!view.summary.best.length && <div className="pm-empty">No closed trades yet.</div>}
        </Panel>
      ) : <PortfolioDetails />}
    </Shell>
  );
}
