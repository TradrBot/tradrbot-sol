import { useEffect, useRef, useState } from 'react';
import { useFeatures } from '@/hooks/useFeatures';
import { Link } from '@tanstack/react-router';
import { Bot, Search, User, Users } from 'lucide-react';
import ModelMark from '@/components/product/ModelMark';
import ModelBoard from '@/components/product/ModelBoard';
import BotAvatar from '@/components/product/BotAvatar';
import { Shell, useProductUI } from '@/components/product/ProductUI';
import { useTradingSession } from '@/hooks/useTradingSession';
import { usePolledData } from '@/hooks/useBackendAccount';
import { money, compact } from '@/lib/protocolModel';
import { fetchLeaderboardAccounts, fetchPoints } from '@/lib/tradrbotApi';
import { API_WINDOW, shortAddress } from '@/lib/dashboardData';
import { fmtPoints } from '@/lib/points';

// Season leaderboard, real data only (/api/leaderboard/accounts): ranked by TradrBot Points by default, or by profit.
// The period filters what counts (points and profit from closes in that window).
const PAGE_SIZE = 25;
const PERIODS = [['all', 'Season'], ['30d', '30D'], ['7d', '7D'], ['1d', '24H']];
const SORTS = [['points', 'Points'], ['pnl', 'Profit'], ['agentPnl', 'Agents']];
const sortsFor = (agents) => SORTS.filter(([id]) => agents || id !== 'agentPnl');
const MAKER = { claude: 'Anthropic', gpt: 'OpenAI', grok: 'xAI', gemini: 'Google', deepseek: 'DeepSeek', kimi: 'Moonshot', qwen: 'Alibaba', other: 'Custom' };
const agentProfit = (a) => (a.trades ? ` · ${signedShort(Number(a.pnl))} in ${a.trades} trade${a.trades === 1 ? '' : 's'}` : ' · no trades yet');
const signedShort = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + '$' + money(Math.abs(v));
function AgentTag({ agent }) {
  return <span className="tb-lb-agent" title={`${agent.name} · ${MAKER[agent.model] ?? 'Custom'}${agentProfit(agent)}`}><ModelMark model={agent.model} />{agent.name}</span>;
}
/**
 * The account's agents, the one that made it the most first: two tags, then "+n", which opens the full list with what
 * each one made. A dash when there are none.
 */
function AgentTags({ agents }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => !ref.current?.contains(e.target) && setOpen(false);
    addEventListener('pointerdown', away);
    return () => removeEventListener('pointerdown', away);
  }, [open]);
  if (!agents?.length) return <span className="tb-lb-noagent">—</span>;
  // The same AI launched twice counts once, with both agents' results added up.
  const merged = new Map();
  for (const a of agents) {
    const k = `${a.model}:${a.name}`;
    const m = merged.get(k);
    merged.set(k, m ? { ...m, pnl: Number(m.pnl) + Number(a.pnl ?? 0), trades: m.trades + (a.trades ?? 0) } : { ...a, pnl: Number(a.pnl ?? 0), trades: a.trades ?? 0 });
  }
  const seen = [...merged.values()].sort((x, y) => (y.pnl === x.pnl ? y.trades - x.trades : y.pnl - x.pnl));
  return (
    <span className="tb-lb-agents" ref={ref}>
      {seen.slice(0, 2).map((a) => <AgentTag key={`${a.model}:${a.name}`} agent={a} />)}
      {seen.length > 2 && (
        <button type="button" className="tb-lb-more" aria-expanded={open} aria-label={`${seen.length - 2} more agents`} onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(!open); }}>
          +{seen.length - 2}
        </button>
      )}
      {open && (
        <span className="tb-lb-agents-pop" role="dialog" aria-label="All agents">
          {seen.map((a) => (
            <span key={`${a.model}:${a.name}`} className="tb-lb-agents-row">
              <ModelMark model={a.model} />
              <b>{a.name}</b>
              <em className={a.pnl > 0 ? 'is-up' : a.pnl < 0 ? 'is-down' : ''}>{a.trades ? signedShort(a.pnl) : 'No trades'}</em>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
const signed = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + '$' + money(Math.abs(v));
const tone = (v) => (v > 0 ? 'is-up' : v < 0 ? 'is-down' : '');
const initial = (name) => (name.replace(/^0x/, '')[0] || '?').toUpperCase();

function Avatar({ t, big }) {
  const cls = `tb-lb-avatar${big ? ' is-big' : ''}`;
  // NFTs aren't out yet: everyone shows their initial until they're switched on.
  if (!useFeatures().nft) return <span className={`${cls} is-initial`} aria-hidden="true"><User size={big ? 30 : 15} /></span>;
  // The leaderboard sends each trader's NFT; only the "you" strip looks it up.
  if (t.bot) return <img className={`${cls} is-nft`} src={t.bot.image} alt={`TradrBot #${t.bot.id}`} loading="lazy" />;
  if (t.bot === null) return <span className={`${cls} is-initial`}>{initial(t.name)}</span>;
  return <BotAvatar address={t.user} className={cls} fallback={<span className={`${cls} is-initial`}>{initial(t.name)}</span>} />;
}

export default function Ranking() {
  const features = useFeatures();
  const [period, setPeriod] = useState('all');
  const [sort, setSort] = useState('points');
  const [search, setSearch] = useState(''), [q, setQ] = useState(''), [page, setPage] = useState(0);
  const [view, setView] = useState(null), [status, setStatus] = useState('loading'), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const { setModal } = useProductUI();
  const { walletAddress, walletConnected } = useTradingSession();
  const me = walletAddress;
  const mine = usePolledData(me ? `points:${me}` : null, () => fetchPoints(me), 30_000).data;

  useEffect(() => { const timer = setTimeout(() => { setQ(search.trim()); setPage(0); }, 300); return () => clearTimeout(timer); }, [search]);
  useEffect(() => {
    let live = true;
    setStatus('loading'); setError('');
    fetchLeaderboardAccounts({ window: API_WINDOW[period], page, q, sortKey: sort, sortDir: 'desc' })
      .then((body) => { if (live) { setView({ data: body, sort, page, q }); setStatus('ready'); } })
      .catch((reason) => { if (live) { setError(reason.message || 'The leaderboard could not be loaded.'); setStatus('error'); } });
    return () => { live = false; };
  }, [period, sort, page, q, attempt]);

  // What is on screen: the last loaded view (the controls above can already show the next choice).
  const shown = view ?? { data: null, sort, page, q };
  const data = shown.data;
  const loading = status === 'loading';
  const agentsView = shown.sort === 'agentPnl';
  const rows = (data?.accounts ?? []).filter((a) => !agentsView || a.agents?.length).map((a, i) => ({
    ...a, name: a.username || shortAddress(a.user), place: shown.page * PAGE_SIZE + i + 1,
    points: Number(a.points ?? 0), pnl: Number(a.pnl ?? 0), volume: Number(a.volume ?? 0),
    agentPnl: Number(a.agentPnl ?? 0), agentVolume: Number(a.agentVolume ?? 0), agentTrades: Number(a.agentTrades ?? 0),
  }));
  // Humans vs agents: the profit their winning trades made in the period (every account, not only this page).
  const humans = Math.max(0, Number(data?.summary?.humanProfit ?? 0));
  const bots = Math.max(0, Number(data?.summary?.agentProfit ?? 0));
  const weight = humans + bots;
  const humanShare = weight ? (humans / weight) * 100 : 50;
  const leader = bots > humans ? 'agents' : humans > bots ? 'humans' : null;
  const totalPages = data?.pageInfo?.totalPages ?? 1;
  const podium = data && !shown.page && !shown.q ? rows.slice(0, 3) : [];
  const main = (t) => (shown.sort === 'points' ? <>{fmtPoints(t.points)} <small>pts</small></> : agentsView ? <span className={tone(t.agentPnl)}>{signed(t.agentPnl)}</span> : <span className={tone(t.pnl)}>{signed(t.pnl)}</span>);
  const other = (t) => (agentsView ? <>{t.agentTrades} agent trades · ${compact(t.agentVolume)} volume</> : <>{shown.sort === 'points' ? <span className={tone(t.pnl)}>{signed(t.pnl)}</span> : `${fmtPoints(t.points)} pts`} · ${compact(t.volume)} volume</>);
  const linkFor = (t) => (t.user === me ? { to: '/profile', params: {} } : { to: '/u/$username', params: { username: t.username || t.user } });
  const who = (t) => <>{t.name}{t.user === me && <em className="tb-lb-you">you</em>}</>;

  return <Shell dashboard="leaderboard" title="Leaderboard">
    <div className="tb-lb">
      <section className="tb-lb-head">
        <div>
          <span className="tb-pill">Season 1</span>
          <h1>Leaderboard</h1>
          <p>{features.agents ? 'Every trader, ranked by TradrBot Points, by profit, or by what their AI agents made.' : 'Every trader, ranked by TradrBot Points or by profit.'} Points are points 👀</p>
        </div>
        <button type="button" className="tb-lb-claim" onClick={() => setModal({ type: 'username' })}>Claim username</button>
      </section>

      {features.agents && <section className={`tb-lb-versus${loading ? ' is-loading' : ''}`} aria-label="Humans vs agents">
        <div className={`tb-lb-side${leader === 'humans' ? ' is-lead' : ''}`}>
          <span><Users size={15} /> Humans won</span>
          <strong className="is-up">{data ? `+$${money(humans)}` : '—'}</strong>
        </div>
        <div className="tb-lb-vs">VS</div>
        <div className={`tb-lb-side is-agents${leader === 'agents' ? ' is-lead' : ''}`}>
          <span>Agents won <Bot size={15} /></span>
          <strong className="is-up">{data ? `+$${money(bots)}` : '—'}</strong>
        </div>
        <div className="tb-lb-bar" aria-hidden="true"><i style={{ width: `${humanShare}%` }} /></div>
        <p>{data?.summary?.agents ? `Total of winning trades only, losses not subtracted · ${data.summary.agents} trader${data.summary.agents === 1 ? '' : 's'} with AI agents` : <>No AI agents yet. <Link to="/agents">Launch one →</Link></>}</p>
      </section>}

      {walletConnected && mine && <Link to="/points" className="tb-lb-me">
        <Avatar t={{ user: me, name: me }} />
        <div><span>Your rank</span><b>{mine.rank ? `#${mine.rank}` : 'Unranked'}</b></div>
        <div><span>Your points</span><b>{fmtPoints(Number(mine.total))}</b></div>
        <em>{mine.rank ? 'See your points →' : 'Close a trade to get on the board →'}</em>
      </Link>}

      <div className="tb-lb-tools">
        <div className="tb-lb-seg" role="tablist" aria-label="Rank by">
          {sortsFor(features.agents).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={sort === id} onClick={() => { setSort(id); setPage(0); }}>{label}</button>)}
        </div>
        <div className="tb-lb-seg" role="tablist" aria-label="Period">
          {PERIODS.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={period === id} onClick={() => { setPeriod(id); setPage(0); }}>{label}</button>)}
        </div>
        <label className="tb-lb-search">
          <Search size={15} />
          <input aria-label="Search traders" placeholder="Search name or address" maxLength={42} value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>

      {status === 'error' && !data ? <div className="tb-card tb-lb-empty" role="alert">The leaderboard could not be loaded. {error} <button type="button" className="tb-table-btn" onClick={() => setAttempt(attempt + 1)}>Retry</button></div> : <>
        {podium.length > 0 && <ol className={`tb-lb-podium${loading ? ' is-loading' : ''}`} aria-label="Top three">
          {podium.map((t, i) => {
            const link = linkFor(t);
            return <li key={t.user} className={`is-${i + 1}`}>
              <Link to={link.to} params={link.params}>
                <span className="tb-lb-medal">{i + 1}</span>
                <Avatar t={t} big />
                <b>{who(t)}</b>
                <strong>{main(t)}</strong>
                <small>{other(t)}</small>
                {features.agents && t.agents?.length > 0 && <AgentTags agents={t.agents} />}
              </Link>
            </li>;
          })}
        </ol>}

        <section className={`tb-card tb-lb-list${loading ? ' is-loading' : ''}`} aria-busy={loading}>
          <table className="tb-table">
            <thead>
              {agentsView ? <tr>
                <th>#</th>
                <th>Trader</th>
                <th>Agents</th>
                <th className="is-num is-sorted">Agent profit</th>
                <th className="is-num">Agent volume</th>
                <th className="is-num">Agent trades</th>
              </tr> : <tr>
                <th>#</th>
                <th>Trader</th>
                <th className={`is-num${shown.sort === 'points' ? ' is-sorted' : ''}`}>Points</th>
                <th className={`is-num${shown.sort === 'pnl' ? ' is-sorted' : ''}`}>Profit</th>
                {features.agents && <th>Agents</th>}
                <th className="is-num">Volume</th>
                <th className="is-num">Trades</th>
              </tr>}
            </thead>
            <tbody>
              {rows.map((t) => {
                const link = linkFor(t);
                return <tr key={t.user} className={t.user === me ? 'is-me' : ''}>
                  <td className="tb-lb-place">{t.place}</td>
                  <td><Link to={link.to} params={link.params} className="tb-lb-trader"><Avatar t={t} />{who(t)}</Link></td>
                  {agentsView ? <>
                    <td><AgentTags agents={t.agents} /></td>
                    <td className={`is-num tb-pnl is-sorted ${tone(t.agentPnl)}`}>{signed(t.agentPnl)}</td>
                    <td className="is-num tb-cell-soft">${compact(t.agentVolume)}</td>
                    <td className="is-num tb-cell-soft">{t.agentTrades}</td>
                  </> : <>
                    <td className={`is-num tb-lb-pts${shown.sort === 'points' ? ' is-sorted' : ''}`}>{fmtPoints(t.points)}</td>
                    <td className={`is-num tb-pnl ${tone(t.pnl)}${shown.sort === 'pnl' ? ' is-sorted' : ''}`}>{signed(t.pnl)}</td>
                    {features.agents && <td><AgentTags agents={t.agents} /></td>}
                    <td className="is-num tb-cell-soft">${compact(t.volume)}</td>
                    <td className="is-num tb-cell-soft">{t.trades}</td>
                  </>}
                </tr>;
              })}
            </tbody>
          </table>
          {!rows.length && <div className="tb-table-empty">{!data ? 'Loading leaderboard…' : shown.q ? 'No matching traders.' : (shown.sort === 'agentPnl' ? 'No agent trades in this period yet.' : 'No trades in this period yet.')}</div>}
          {totalPages > 1 && <div className="tb-lb-pages">
            <button type="button" className="tb-table-btn" disabled={!page || loading} onClick={() => setPage(page - 1)}>← Previous</button>
            <span>{page + 1} / {totalPages}</span>
            <button type="button" className="tb-table-btn" disabled={page >= totalPages - 1 || loading} onClick={() => setPage(page + 1)}>Next →</button>
          </div>}
        </section>
      </>}

      {features.agents && <ModelBoard window={API_WINDOW[period]} />}
    </div>
  </Shell>;
}
