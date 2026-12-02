import { useEffect, useState } from 'react';
import { useFeatures } from '@/hooks/useFeatures';
import { createPortal } from 'react-dom';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, Check, Copy, KeyRound, Pause, Play, Rocket, ShieldCheck, Square, Terminal, Ticket, X } from 'lucide-react';
import { Shell, useProductUI } from '@/components/product/ProductUI';
import ModelMark from '@/components/product/ModelMark';
import { useTradingSession } from '@/hooks/useTradingSession';
import { usePolledData } from '@/hooks/useBackendAccount';
import { AGENT_MODELS, agentSetup, buyTradePack, controlHostedAgent, createAgent, fetchAgents, fetchHostedAgents, fetchRunnerInfo, launchHostedAgent, renewAgent, revokeAgent } from '@/lib/agents';
import { money, compact } from '@/lib/protocolModel';
import { fmtPoints } from '@/lib/points';

const signed = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + '$' + money(Math.abs(v));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** The runner looks again 15 minutes after the last decision, or sooner when a market moves 0.5%. Ticks every 30 s. */
function NextCheck({ at }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  const left = Math.ceil((Date.parse(at) + 15 * 60_000 - now) / 60_000);
  return <p className="tb-agent-next"><i aria-hidden="true" />{left > 1 ? `Watching the market. Next look in about ${left} min, sooner if the price moves.` : 'Watching the market. Next look in about a minute.'}</p>;
}

const ago = (iso) => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
const AMOUNTS = [10, 20, 50, 100, 200];
const RISK_TEXT = {
  safe: 'Small, careful trades. A position survives a 20% move against it.',
  balanced: 'Follows clear trends. A 4% move against a position liquidates it.',
  aggressive: 'Big swings, fast in and out. A 1% move against a position liquidates it.',
  degen: 'Maximum leverage. A 0.1% move against a position liquidates it.',
};
const STATUS = { running: 'Running', paused: 'Paused', no_credits: 'Out of trades', daily_limit: 'Done for today', stopped: 'Stopped' };
const HOSTED = ['claude', 'gpt', 'grok', 'gemini', 'deepseek', 'kimi', 'qwen'];
const walletError = (e, fallback) => (e?.code === 4001 || /reject|denied/i.test(e?.message ?? '') ? 'Cancelled in your wallet.' : e?.message || fallback);

function Sheet({ icon, title, onClose, closable = true, children, wide }) {
  useEffect(() => {
    if (!closable) return undefined;
    const onKey = (e) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose, closable]);
  return createPortal(
    <div className="tb-invite-backdrop" onPointerDown={(e) => closable && e.target === e.currentTarget && onClose()}>
      <div className={`tb-agent-sheet${wide ? ' is-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="tb-invite-head">
          <span className="tb-invite-icon">{icon}</span>
          <h2>{title}</h2>
          {closable && <button type="button" aria-label="Close" onClick={onClose}><X size={18} /></button>}
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- hosted: launch

/** Three questions: which AI, how much per trade, how much risk. TradrBot runs it from then on. */
function LaunchSheet({ info, onClose, onLaunched }) {
  const { account } = useTradingSession();
  const balance = Number(account.availableMargin ?? 0);
  const [model, setModel] = useState('claude');
  const [amount, setAmount] = useState(20);
  const [custom, setCustom] = useState('');
  const [risk, setRisk] = useState('balanced');
  const [notes, setNotes] = useState('');
  const [showNotes, setShowNotes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);
  const models = info?.models ?? [];
  const chosen = models.find((m) => m.id === model);
  const riskInfo = info?.styles?.find((x) => x.id === risk);
  const perTrade = custom ? Number(custom) : amount;
  const validAmount = perTrade >= 10;
  const dailyStop = Math.round(perTrade * 3);
  // Every position is at least $1,000 (margin × leverage): small amounts need high leverage.
  const minPosition = info?.minPositionUsdg ?? 1000;
  const minLeverage = validAmount ? Math.ceil(minPosition / perTrade) : 1;
  const allowed = (st) => st.maxLeverage >= minLeverage;
  const maxLev = riskInfo?.maxLeverage;
  const lowLev = maxLev ? Math.min(Math.max(minLeverage, 1), maxLev) : null;
  const levText = !maxLev ? '—' : lowLev >= maxLev ? `${maxLev}×` : minLeverage > 1 ? `${lowLev}× to ${maxLev}×` : `up to ${maxLev}×`;
  const posText = validAmount && maxLev ? ` (a $${compact(perTrade * lowLev)}${lowLev < maxLev ? `–$${compact(perTrade * maxLev)}` : ''} position)` : '';
  useEffect(() => {
    const styles = info?.styles ?? [];
    const current = styles.find((x) => x.id === risk);
    if (current && !allowed(current)) {
      const next = styles.find(allowed);
      if (next) setRisk(next.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minLeverage, info]);

  async function launch() {
    setBusy(true);
    setError('');
    try {
      const r = await launchHostedAgent({ config: account.protocol.config, wallet: account.wallet, model, style: risk, name: chosen?.label ?? AGENT_MODELS[model].name, instructions: notes, maxMargin: perTrade, maxDailyLoss: dailyStop });
      setDone(r);
      onLaunched?.();
    } catch (e) {
      setError(walletError(e, 'Could not launch the agent.'));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <Sheet icon={<Rocket size={18} />} title={`${chosen?.label ?? 'Your agent'} is live`} onClose={onClose}>
        <div className="tb-launch-done">
          <span className="tb-agent-mark is-big"><ModelMark model={model} /></span>
          <p>It is reading the market now. It decides every {info?.cadence?.minutes ?? 15} minutes, or sooner when the price moves, and explains every trade on this page.</p>
          <p className="tb-invite-note">{done.tradesLeft ? `You have ${done.tradesLeft} ${done.tradesLeft === 1 ? 'trade' : 'trades'} left, for any of your agents.` : 'Buy a pack of trades to get it going.'} Your first agent trade earns you 5,000 points.</p>
        </div>
        <button type="button" className="tb-agent-primary" onClick={onClose}>Watch it trade</button>
      </Sheet>
    );
  }
  return (
    <Sheet icon={<Rocket size={18} />} title="Launch an agent" onClose={onClose} closable={!busy}>
      <ol className="tb-launch-steps">
        <li>
          <h3><span>1</span> Which AI?</h3>
          <div className="tb-agent-models is-7" role="radiogroup" aria-label="AI model">
            {models.map((m) => (
              <button key={m.id} type="button" role="radio" aria-checked={model === m.id} className={model === m.id ? 'is-on' : ''} onClick={() => setModel(m.id)} disabled={busy}>
                <span><ModelMark model={m.id} /></span>
                <b>{m.label}</b>
                <small>{m.country === 'cn' ? '🇨🇳' : '🇺🇸'} {m.maker}</small>
              </button>
            ))}
          </div>
        </li>
        <li>
          <h3><span>2</span> How much per trade?</h3>
          <div className="tb-launch-chips">
            {AMOUNTS.map((v) => <button key={v} type="button" className={!custom && amount === v ? 'is-on' : ''} onClick={() => { setAmount(v); setCustom(''); }} disabled={busy}>${v}</button>)}
            <label className={`tb-launch-other${custom ? ' is-on' : ''}`}>$<input inputMode="decimal" placeholder="Other" value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^0-9.]/g, ''))} disabled={busy} /></label>
          </div>
          <p className="tb-launch-hint">
            {!validAmount ? 'The minimum is $10 per trade.' : `Each trade puts up to $${money(perTrade, 0)} of your balance at risk.`}
            {balance > 0 && validAmount ? ` Your balance: $${money(balance)}.` : ''}
          </p>
          {validAmount && minLeverage > 1 && <p className="tb-launch-note">Every trade must be at least a <b>${money(minPosition, 0)} position</b> (amount × leverage), so with ${money(perTrade, 0)} per trade the agent uses <b>at least {minLeverage}×</b>.{minLeverage >= 25 ? ' Pick a bigger amount for lower leverage.' : ''}</p>}
        </li>
        <li>
          <h3><span>3</span> How much risk?</h3>
          <div className="tb-launch-risk" role="radiogroup" aria-label="Risk">
            {(info?.styles ?? []).map((st) => (
              <button key={st.id} type="button" role="radio" aria-checked={risk === st.id} className={`is-${st.id}${risk === st.id ? ' is-on' : ''}`} onClick={() => setRisk(st.id)} disabled={busy || !allowed(st)} title={allowed(st) ? undefined : `Needs at least ${minLeverage}× with $${perTrade} per trade`}>
                <b>{st.label}</b>
                <small>{allowed(st) ? `up to ${st.maxLeverage}×` : `needs $${Math.ceil(minPosition / st.maxLeverage)}+`}</small>
              </button>
            ))}
          </div>
          <p className="tb-launch-hint">{RISK_TEXT[risk]}</p>
        </li>
      </ol>
      {showNotes
        ? <label className="tb-agent-name"><span>Extra instructions (optional)</span><input value={notes} maxLength={400} placeholder="e.g. Only trade BTC. Never hold more than an hour." onChange={(e) => setNotes(e.target.value)} disabled={busy} /></label>
        : <button type="button" className="tb-launch-more" onClick={() => setShowNotes(true)}>+ Add instructions</button>}
      <div className="tb-launch-summary">
        <p><b>{chosen?.label ?? 'Your agent'}</b> will trade <b>${validAmount ? money(perTrade, 0) : '—'} per trade</b> at <b>{levText}</b>{posText}. It stops for the day if it loses ${validAmount ? money(dailyStop, 0) : '—'}.</p>
        <p className="tb-launch-free"><Ticket size={14} /> {info?.freeTrades ?? 2} free trades, then packs from $2 for 5 trades.</p>
      </div>
      {error && <p className="tb-invite-error">{error}</p>}
      <button type="button" className="tb-agent-primary" onClick={launch} disabled={busy || !account.wallet || !validAmount || info?.enabled === false}>
        {busy ? 'Sign in your wallet…' : info?.enabled === false ? 'Agents are offline right now' : `Launch ${chosen?.label ?? 'agent'}`}
      </button>
      <p className="tb-invite-note"><ShieldCheck size={13} /> One signature, no SOL needed. The agent can trade your balance but can never withdraw it.</p>
    </Sheet>
  );
}

// ---------------------------------------------------------------- hosted: trades (one balance for the wallet)

/** The wallet's trades left: any of its agents can use them. */
function TradesLeft({ trades, onBuy }) {
  const left = trades.left;
  return (
    <div className={`tb-trades-left${left === 0 ? ' is-empty' : ''}`}>
      <Ticket size={18} />
      <div>
        <b>{left} {left === 1 ? 'trade' : 'trades'} left</b>
        <small>{left === 0 ? 'Buy more so your agents keep trading' : `For any of your agents${trades.free ? ` · ${trades.free} free` : ''}`}</small>
      </div>
      <button type="button" onClick={onBuy}>Buy trades</button>
    </div>
  );
}

// ---------------------------------------------------------------- hosted: buy trades

function BuySheet({ packs, treasury, onClose, onBought }) {
  const { account } = useTradingSession();
  const { notify } = useProductUI();
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  async function buy(p) {
    setBusy(p.usdg);
    setError('');
    try {
      await buyTradePack({ config: account.protocol.config, wallet: account.wallet, treasury, usdg: p.usdg });
      notify(`${p.trades} trades added. Use them with any of your agents.`);
      onBought();
      onClose();
    } catch (e) {
      setError(walletError(e, 'The payment did not go through.'));
    } finally {
      setBusy(null);
    }
  }
  const best = packs.reduce((b, p) => (!b || p.trades / p.usdg > b.trades / b.usdg ? p : b), null);
  return (
    <Sheet icon={<Ticket size={18} />} title="Buy trades" onClose={onClose} closable={busy == null}>
      <p className="tb-agent-lede">Your trades work with any of your agents: start with GPT, switch to Grok or Claude, they all use the same trades. Each trade an agent opens uses one. A pack pays for the AI's thinking, not the size of the trade.</p>
      <div className="tb-packs">
        {packs.map((p) => (
          <button key={p.usdg} type="button" className={p === best ? 'is-best' : ''} onClick={() => buy(p)} disabled={busy != null}>
            {p === best && <em>Best value</em>}
            <strong>{p.trades} trades</strong>
            <span>${p.usdg}</span>
            <small>${(p.usdg / p.trades).toFixed(2)} per trade</small>
            <i>{busy === p.usdg ? 'Sign in your wallet…' : 'Buy'}</i>
          </button>
        ))}
      </div>
      {error && <p className="tb-invite-error">{error}</p>}
      <p className="tb-invite-note">Paid from your trading balance in USDG. One signature, no SOL needed.</p>
    </Sheet>
  );
}

// ---------------------------------------------------------------- hosted: card

function DecisionRow({ d }) {
  const det = d.details ?? {};
  const what = d.action === 'open' ? `${det.side === 'short' ? 'Short' : 'Long'} ${det.market ?? ''} · $${det.marginUsdg ?? det.asked?.marginUsdg ?? '?'} ×${det.leverage ?? '?'}`
    : d.action === 'close' ? `Closed ${det.market ?? ''} ${det.side ?? ''}${det.pnlUsdg != null ? ` · ${signed(det.pnlUsdg)}` : ''}`
    : d.action === 'hold' ? 'Waiting' : d.action === 'skip' ? 'Skipped' : 'Error';
  return (
    <li className={`tb-decision is-${d.action}${d.ok ? '' : ' is-failed'}`}>
      <div><b>{what}</b><time>{ago(d.at)}</time></div>
      {d.reason && <p>{d.reason}</p>}
      {!d.ok && d.error && <p className="tb-decision-error">{d.error}</p>}
    </li>
  );
}

/** The agent's open position, live: PnL moves with the price, and the owner can close it any time. */
function AgentPosition({ p, onClosed }) {
  const { account } = useTradingSession();
  const { notify } = useProductUI();
  const [busy, setBusy] = useState(false);
  const pnl = Number(p.pnl || 0);
  const roe = p.margin ? (pnl / p.margin) * 100 : 0;
  const fmt = (v) => (v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: v < 10 ? 4 : 2 }));
  async function close() {
    setBusy(true);
    const r = await account.closePosition(p.id);
    setBusy(false);
    if (!r.ok) notify(r.error || 'Could not close the position.');
    else { notify('Position closed.'); onClosed?.(); }
  }
  return (
    <div className="tb-agent-pos">
      <div className="tb-agent-pos-head">
        <span className={`tb-side is-${p.side}`}>{p.side === 'long' ? 'Long' : 'Short'}</span>
        <b>{p.symbol.replace('-PERP', '')} · ${money(p.margin)} ×{p.leverage}</b>
        <strong className={pnl > 0 ? 'is-up' : pnl < 0 ? 'is-down' : ''}>{signed(pnl)} <small>{roe >= 0 ? '+' : ''}{roe.toFixed(1)}%</small></strong>
      </div>
      <dl>
        <div><dt>Entry</dt><dd>{fmt(p.entry)}</dd></div>
        <div><dt>Now</dt><dd>{fmt(p.mark)}</dd></div>
        <div><dt>Liquidation</dt><dd>{fmt(p.liq)}</dd></div>
        <div><dt>Size</dt><dd>${compact(p.notional)}</dd></div>
      </dl>
      <div className="tb-agent-pos-actions">
        <Link to="/trade" className="tb-agent-pos-link">See it on the trade page →</Link>
        <button type="button" onClick={close} disabled={busy || p.liquidatable}>{busy ? 'Closing…' : p.liquidatable ? 'Liquidating' : 'Close position'}</button>
      </div>
    </div>
  );
}

function HostedCard({ a, stats, info, onChanged }) {
  const { account } = useTradingSession();
  const { notify } = useProductUI();
  const [busy, setBusy] = useState('');
  const [all, setAll] = useState(false);
  const open = (account.positions ?? []).filter((p) => p.signer === a.key);
  const pnl = Number(stats?.pnl ?? 0);
  const maxLev = Math.min(info?.styles?.find((s) => s.id === a.style)?.maxLeverage ?? a.maxLeverage, a.maxLeverage);
  const control = (action, ok) => async () => {
    setBusy(action);
    try {
      await controlHostedAgent({ wallet: account.wallet, key: a.key, action });
      notify(ok);
      onChanged();
    } catch (e) {
      notify(walletError(e, 'Something went wrong.'));
    } finally {
      setBusy('');
    }
  };
  return (
    <li className={`tb-agent-card is-hosted is-${a.status}`}>
      <div className="tb-agent-card-head">
        <span className="tb-agent-mark"><ModelMark model={a.model} /></span>
        <div>
          <b>{a.name}</b>
          <small>${money(a.maxMargin, 0)} per trade · {a.styleLabel ?? a.style} (up to {maxLev}×)</small>
        </div>
        <span className={`tb-agent-status is-${a.status === 'running' ? 'active' : a.status === 'stopped' ? 'revoked' : 'expired'}`}>{a.status === 'running' && <i className="tb-live-dot" />}{STATUS[a.status] ?? a.status}</span>
      </div>

{a.status === 'no_credits' && <p className="tb-agent-paused-note">Out of trades. Buy more above and it starts again.</p>}

      <dl className="tb-agent-stats is-3">
        <div><dt>Profit</dt><dd className={pnl > 0 ? 'is-up' : pnl < 0 ? 'is-down' : ''}>{signed(pnl)}</dd></div>
        <div><dt>Trades done</dt><dd>{stats?.trades ?? 0}{stats?.open ? <small> +{stats.open} open</small> : null}</dd></div>
        <div><dt>Points</dt><dd>{fmtPoints(Number(stats?.points ?? 0))}</dd></div>
      </dl>
      {a.aiCost?.decisions > 0 && <p className="tb-agent-cost">AI thinking so far: <b>${a.aiCost.total.toFixed(4)}</b> for {a.aiCost.decisions} decision{a.aiCost.decisions === 1 ? '' : 's'} (${(a.aiCost.total / a.aiCost.decisions).toFixed(4)} each)</p>}

      {open.map((p) => <AgentPosition key={p.id} p={p} onClosed={onChanged} />)}

      {a.decisions?.length ? <>
        {a.status === 'running' && <NextCheck at={a.decisions[0].at} />}
        <ul className="tb-decisions">{a.decisions.slice(0, all ? 12 : 3).map((d) => <DecisionRow key={d.id} d={d} />)}</ul>
        {a.decisions.length > 3 && <button type="button" className="tb-launch-more" onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show more decisions'}</button>}
      </> : <p className="tb-invite-note">{a.status === 'running' ? 'Reading the market… its first decision shows up here within a minute.' : 'No decisions yet.'}</p>}

      {a.status !== 'stopped' && <div className="tb-agent-card-actions">
        {a.status === 'paused'
          ? <button type="button" onClick={control('resume', `${a.name} is back on.`)} disabled={!!busy}><Play size={13} /> {busy === 'resume' ? 'Sign…' : 'Resume'}</button>
          : <button type="button" onClick={control('pause', `${a.name} paused. Open positions stay open.`)} disabled={!!busy}><Pause size={13} /> {busy === 'pause' ? 'Sign…' : 'Pause'}</button>}
        <button type="button" className="is-danger" onClick={control('stop', `${a.name} stopped for good.`)} disabled={!!busy}><Square size={12} /> Stop</button>
      </div>}
    </li>
  );
}

// ---------------------------------------------------------------- your own AI (MCP / API)

function CopyBox({ label, text }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="tb-agent-copy">
      <div className="tb-agent-copy-head">
        <span>{label}</span>
        <button type="button" onClick={() => navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
          {copied ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy</>}
        </button>
      </div>
      <pre>{text}</pre>
    </div>
  );
}

/** Your own AI or bot: an agent key (shown once) plus the setup for code, Claude Code or MCP apps. */
function ConnectSheet({ onClose, onCreated }) {
  const { account } = useTradingSession();
  const user = account.protocol?.wallet;
  const [model, setModel] = useState('claude');
  const [name, setName] = useState('');
  const [step, setStep] = useState('form');
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');
  const [created, setCreated] = useState(null);
  const [tab, setTab] = useState('code');
  const [saved, setSaved] = useState(false);
  async function create() {
    setError('');
    setStep('signing');
    try {
      const label = name.trim() || AGENT_MODELS[model].name;
      const r = await createAgent({ config: account.protocol.config, wallet: account.wallet, model, name: label, onStatus: setStage });
      setCreated({ ...r, model, name: label });
      setStep('done');
      onCreated?.();
    } catch (e) {
      setError(walletError(e, 'Could not create the key.'));
      setStep('form');
    }
  }
  const setup = created && agentSetup({ privateKey: created.privateKey, wallet: user });
  if (step === 'done') {
    return (
      <Sheet icon={<Terminal size={18} />} title={`${created.name} is ready`} onClose={onClose} closable={saved} wide>
        <div className="tb-agent-warn">
          <AlertTriangle size={16} />
          <p><b>Copy this key now. It is shown only once.</b> Whoever has it can open and close trades with your balance (never withdraw). Keep it private.</p>
        </div>
        <CopyBox label="Agent key" text={created.privateKey} />
        <div className="tb-lb-seg tb-agent-tabs" role="tablist">
          {[['code', 'Your own bot (code)'], ['mcp', 'Claude Code'], ['desktop', 'Other MCP apps']].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
        {tab === 'code' && <>
          <CopyBox label="1. Install, and put these in your bot's environment" text={`npm i tradrbot-mcp\n\n${setup.envFile}`} />
          <CopyBox label="2. Trade from your code" text={`import { createClient } from "tradrbot-mcp/client.mjs";\n\nconst tb = createClient({\n  agentKey: process.env.TRADRBOT_AGENT_KEY,\n  wallet: process.env.TRADRBOT_WALLET,\n  relayerUrl: process.env.TRADRBOT_RELAYER_URL,\n  apiUrl: process.env.TRADRBOT_API_URL,\n  pricesUrl: process.env.TRADRBOT_PRICES_URL,\n});\n\n// $20 long on BTC at 10×\nconst { positionId } = await tb.open({ market: "BTC", side: "long", marginUsdg: 20, leverage: 10 });\n// … your strategy decides when …\nawait tb.close({ positionId });`} />
        </>}
        {tab === 'mcp' && <CopyBox label="Run in your terminal, then start a new Claude Code session" text={setup.claudeCode} />}
        {tab === 'desktop' && <CopyBox label="Add to mcpServers in the app's config (Claude Desktop, Cursor…)" text={setup.desktop} />}
        <p className="tb-invite-note">{tab === 'code' ? 'Your code decides and trades on its own, 24/7.' : 'Chat apps read prices and positions and can suggest trades, but some (like Claude) will not place orders on their own. For an AI that trades by itself, use “Launch an agent” or your own bot.'}</p>
        <label className="tb-agent-saved"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I saved the key</label>
        <button type="button" className="tb-agent-primary" onClick={onClose} disabled={!saved}>Done</button>
      </Sheet>
    );
  }
  return (
    <Sheet icon={<Terminal size={18} />} title="Use your own AI" onClose={onClose} closable={step === 'form'}>
      <p className="tb-agent-lede">Run the AI yourself, <b>on your own API key</b> (Anthropic, OpenAI, xAI, Google, DeepSeek, Moonshot, Alibaba, OpenRouter…). It connects to TradrBot through our <b>MCP skill</b>, which gives it the tools to trade: markets, account, open and close. You pay your AI provider directly, so there are no TradrBot packs.</p>
      <ol className="tb-own-steps">
        <li><b>Create an agent key here</b>: two signatures, no SOL needed.</li>
        <li><b>Add the TradrBot MCP to your AI</b> (Claude Code, Cursor, any MCP app) or to your own bot's code, with that key.</li>
        <li><b>Your AI trades</b>: it thinks on your API key and places orders through the MCP. TradrBot executes them on Solana and pays the fees.</li>
      </ol>
      <ul className="tb-agent-safety">
        <li><Check size={14} /> The key can open and close trades with your balance.</li>
        <li><Check size={14} /> It can never withdraw or move your funds.</li>
        <li><Check size={14} /> Valid 7 days; renew it in one signature, revoke it any time.</li>
      </ul>
      <p className="tb-agent-lede">Which AI will use it? <small className="tb-own-sub">So the leaderboard knows which model traded.</small></p>
      <div className="tb-agent-models is-4" role="radiogroup" aria-label="Model">
        {['claude', 'gpt', 'grok', 'gemini', 'deepseek', 'kimi', 'qwen', 'other'].map((id) => (
          <button key={id} type="button" role="radio" aria-checked={model === id} className={model === id ? 'is-on' : ''} onClick={() => setModel(id)} disabled={step === 'signing'}>
            <span><ModelMark model={id} /></span>
            <b>{AGENT_MODELS[id].name}</b>
            <small>{AGENT_MODELS[id].maker}</small>
          </button>
        ))}
      </div>
      <label className="tb-agent-name">
        <span>Name</span>
        <input value={name} maxLength={24} placeholder={AGENT_MODELS[model].name} onChange={(e) => setName(e.target.value)} disabled={step === 'signing'} />
      </label>
      {error && <p className="tb-invite-error">{error}</p>}
      <button type="button" className="tb-agent-primary" onClick={create} disabled={step === 'signing' || !account.wallet}>
        {step === 'signing' ? (stage === 'label' ? 'Sign 2 of 2: name the key…' : 'Sign 1 of 2: authorize the key…') : 'Create agent key'}
      </button>
      <p className="tb-invite-note">Two signatures, no SOL needed.</p>
    </Sheet>
  );
}

function KeyCard({ a, onChanged }) {
  const { account } = useTradingSession();
  const { notify } = useProductUI();
  const [busy, setBusy] = useState('');
  const pnl = Number(a.stats.pnl);
  const days = a.expiresAt ? Math.max(0, Math.ceil((a.expiresAt * 1000 - Date.now()) / 864e5)) : 0;
  const run = (kind, fn, done) => async () => {
    setBusy(kind);
    try {
      await fn({ config: account.protocol.config, wallet: account.wallet, key: a.key });
      notify(done);
      onChanged();
    } catch (e) {
      notify(walletError(e, 'Something went wrong.'));
    } finally {
      setBusy('');
    }
  };
  return (
    <li className={`tb-agent-card is-${a.status}`}>
      <div className="tb-agent-card-head">
        <span className="tb-agent-mark"><ModelMark model={a.model} /></span>
        <div>
          <b>{a.name}</b>
          <small>Your own AI · key {short(a.key)}</small>
        </div>
        <span className={`tb-agent-status is-${a.status}`}>{a.status === 'active' ? `Active · ${days}d left` : a.status === 'expired' ? 'Expired' : 'Revoked'}</span>
      </div>
      <dl className="tb-agent-stats is-3">
        <div><dt>Profit</dt><dd className={pnl > 0 ? 'is-up' : pnl < 0 ? 'is-down' : ''}>{signed(pnl)}</dd></div>
        <div><dt>Trades done</dt><dd>{a.stats.trades}{a.stats.open ? <small> +{a.stats.open} open</small> : null}</dd></div>
        <div><dt>Points</dt><dd>{fmtPoints(Number(a.stats.points))}</dd></div>
      </dl>
      {a.status !== 'revoked' && <div className="tb-agent-card-actions">
        {(a.status === 'expired' || days <= 2) && <button type="button" onClick={run('renew', renewAgent, `${a.name} renewed for 7 days.`)} disabled={!!busy}>{busy === 'renew' ? 'Sign in your wallet…' : 'Renew 7 days'}</button>}
        {a.status === 'active' && <button type="button" className="is-danger" onClick={run('revoke', revokeAgent, `${a.name} revoked. It can no longer trade.`)} disabled={!!busy}>{busy === 'revoke' ? 'Confirm in your wallet…' : 'Revoke key'}</button>}
      </div>}
    </li>
  );
}

// ---------------------------------------------------------------- page

/** Agents open a few days after launch: until then the page says what is coming. */
export default function Agents() {
  const { agents } = useFeatures();
  return agents ? <AgentsLive /> : <AgentsSoon />;
}

function AgentsSoon() {
  return <Shell dashboard="agents" title="Agents">
    <div className="tb-page tb-page-single">
      <section className="tb-card tb-agents-hero tb-agents-soon">
        <span className="tb-pill">Coming soon</span>
        <h2>An AI that trades for you.</h2>
        <p>Pick an AI, tell it how much to use per trade and how much risk to take. It trades your balance and explains every move. It can never withdraw.</p>
        <ul className="tb-model-strip" aria-label="AIs coming">
          {HOSTED.map((id) => <li key={id} title={`${AGENT_MODELS[id].name} · ${AGENT_MODELS[id].maker}`}><ModelMark model={id} /><span>{AGENT_MODELS[id].name}</span></li>)}
        </ul>
        <p className="tb-agents-soon-note">Opening in a few days. Your agent's first trade will earn you 5,000 points.</p>
        <Link to="/trade" className="tb-agent-primary">Trade now</Link>
      </section>
    </div>
  </Shell>;
}

function AgentsLive() {
  const { walletConnected, account } = useTradingSession();
  const { setModal, notify } = useProductUI();
  const user = account.protocol?.wallet;
  const [sheet, setSheet] = useState(null); // 'launch' | 'own' | { buy: agent }
  const keys = usePolledData(user ? `agents:${user.toLowerCase()}` : null, () => fetchAgents(user), 20_000);
  const hosted = usePolledData(user ? `hosted:${user.toLowerCase()}` : null, () => fetchHostedAgents(user), 15_000);
  const info = usePolledData('runner-info', fetchRunnerInfo, 300_000).data;
  const hostedList = hosted.data?.agents ?? [];
  const hostedKeys = new Set(hostedList.map((a) => a.key));
  const ownKeys = (keys.data?.agents ?? []).filter((a) => !hostedKeys.has(a.key));
  const statsOf = (key) => keys.data?.agents?.find((x) => x.key === key)?.stats;
  const refresh = () => { keys.retry(); hosted.retry(); };
  const bonus = keys.data?.firstTradeBonus;
  const packs = hosted.data?.packs ?? info?.packs ?? [];
  // An agent trades the account's balance: the account has to exist (first deposit) first.
  const open = (which) => () => {
    if (!walletConnected) return setModal({ type: 'wallet' });
    if (account.activated === false) {
      notify('Make your first deposit, then set up your agent.');
      return setModal({ type: 'deposit-trade' });
    }
    setSheet(which);
  };

  return <Shell dashboard="agents" title="Agents">
    <div className="tb-page tb-page-single">
      <section className="tb-card tb-agents-hero">
        <span className="tb-pill">{bonus?.earned ? 'First agent trade bonus earned' : '+5,000 pts on your agent’s first trade'}</span>
        <h2>Let an AI trade for you.</h2>
        <p>Pick an AI, tell it how much to use per trade and how much risk to take. It trades your balance and explains every move. It can never withdraw.</p>
        <ul className="tb-model-strip" aria-label="Available AIs">
          {HOSTED.map((id) => <li key={id} title={`${AGENT_MODELS[id].name} · ${AGENT_MODELS[id].maker}`}><ModelMark model={id} /><span>{AGENT_MODELS[id].name}</span></li>)}
        </ul>
        <div className="tb-agent-paths">
          <button type="button" className="tb-agent-path is-main" onClick={open('launch')}>
            <Rocket size={20} />
            <b>Launch an agent</b>
            <span>TradrBot runs it for you, 24/7. Nothing to install.</span>
            <small>{info ? `${info.freeTrades} free trades, then from $2 for 5 trades` : 'Free trades to start'}</small>
          </button>
          <button type="button" className="tb-agent-path" onClick={open('own')}>
            <Terminal size={20} />
            <b>Use your own AI</b>
            <span>Plug in your own bot, Claude Code or any MCP app with an agent key.</span>
            <small>For developers · no packs needed</small>
          </button>
        </div>
      </section>

      {walletConnected && <section className="tb-card">
        <h2>Your agents</h2>
        {hosted.data?.trades && <TradesLeft trades={hosted.data.trades} onBuy={() => setSheet({ buy: true })} />}
        {hostedList.length || ownKeys.length ? <ul className="tb-agent-list">
          {hostedList.map((a) => <HostedCard key={a.key} a={a} stats={statsOf(a.key)} info={info} onChanged={refresh} />)}
          {ownKeys.map((a) => <KeyCard key={a.key} a={a} onChanged={refresh} />)}
        </ul> : <div className="tb-agent-empty"><KeyRound size={20} /><p>No agents yet. Launch one and it shows up here with every trade and why it made it.</p></div>}
      </section>}

      <section className="tb-card">
        <h2>How it works</h2>
        <ol className="tb-rules">
          <li><span>01</span><div><b>Choose the AI, the amount and the risk</b><p>Claude, GPT, Grok, Gemini, DeepSeek, Kimi or Qwen. How much per trade and how much risk: Safe (5×), Balanced (25×), Aggressive (100×) or Degen (1,000×). Every trade is at least a $1,000 position, so $10 per trade means 100× or more, and Safe needs $200.</p></div></li>
          <li><span>02</span><div><b>It trades on its own</b><p>Every 15 minutes, or sooner when the market moves, it looks at prices and decides: open, close or wait. Each decision comes with its reasoning, right on this page.</p></div></li>
          <li><span>03</span><div><b>You stay in control</b><p>TradrBot enforces your limits, whatever the AI asks. It stops for the day after losing 3× its amount per trade. Pause, stop or close its positions any time. It can never withdraw.</p></div></li>
          <li><span>04</span><div><b>Pay per trade, not per month</b><p>Your first {info?.freeTrades ?? 2} trades are free. Then packs: {packs.map((p) => `$${p.usdg} = ${p.trades} trades`).join(' · ') || '$2 = 5 trades'}. Your trades work with any of your agents, so you can switch AIs anytime. A pack pays for the AI’s thinking; it is not the size of the trade. Trades your agent opens pay a 3% fee instead of 2%.</p></div></li>
        </ol>
        <Link to="/leaderboard" className="tb-app-link">See which AI is winning: Humans vs Agents →</Link>
      </section>
    </div>
    {sheet === 'launch' && <LaunchSheet info={info} onClose={() => setSheet(null)} onLaunched={refresh} />}
    {sheet === 'own' && <ConnectSheet onClose={() => setSheet(null)} onCreated={refresh} />}
    {sheet?.buy && <BuySheet packs={packs} treasury={hosted.data?.treasury} onClose={() => setSheet(null)} onBought={refresh} />}
  </Shell>;
}
