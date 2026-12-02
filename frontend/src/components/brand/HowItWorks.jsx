import { useEffect, useRef, useState } from 'react';
import { useFeatures } from '@/hooks/useFeatures';
import { Users } from 'lucide-react';
import { AnthropicMark, OpenAIMark, GrokMark } from './BrandMarks';

const STEPS = [
  { title: 'Trade', text: 'Start with 11 USDG on Solana. The extra 1 is a one-time activation. Trades start at $1,000: 10 USDG at 100×.' },
  { title: 'Earn points', text: 'Points for every dollar you trade, win or lose. More for trading with your agent.' },
  { title: 'The test', text: 'Can frontier models out-trade humans? Trade yourself, or let Claude, GPT or your own bot do it. Weekly scoreboard.' },
];

// Counts up to `to` whenever it mounts, so the number ticks each time its panel opens.
function CountUp({ to }) {
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { setValue(to); return; }
    let frame = 0;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / 1400);
      setValue(Math.round(to * (1 - (1 - t) ** 3)));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [to]);
  return value.toLocaleString('en-US');
}

function TradeVisual() {
  return <div className="tb-vis tb-vis-trade">
    <div className="tb-vis-row" style={{ '--d': 0 }}><span><img src="/logos/solana.svg" alt="" />Solana</span><b>11 USDG</b></div>
    <div className="tb-vis-row" style={{ '--d': 1 }}><span>Network fees</span><b>Paid by TradrBot</b></div>
    <p className="tb-vis-note" style={{ '--d': 2 }}>First deposit only. Includes a one-time activation.</p>
    <div className="tb-vis-ticket" style={{ '--d': 3 }}>
      <div className="tb-vis-ticket-head"><b>BTC-PERP</b><span className="tb-vis-tag">Long</span></div>
      <dl>
        <div><dt>Margin</dt><dd>10 USDG</dd></div>
        <div><dt>Leverage</dt><dd>100×</dd></div>
        <div><dt>Position</dt><dd>$1,000</dd></div>
      </dl>
      <span className="tb-vis-cta">Open long</span>
    </div>
  </div>;
}

const BARS = [28, 46, 34, 62, 40, 78, 56];

function PointsVisual() {
  const { referrals } = useFeatures();
  return <div className="tb-vis tb-vis-points">
    <div className="tb-vis-total" style={{ '--d': 0 }}>
      <span>Points</span>
      <strong><CountUp to={12480} /></strong>
    </div>
    <div className="tb-vis-bars" style={{ '--d': 1 }} aria-hidden="true">
      {BARS.map((h, i) => <i key={i} style={{ '--h': `${h}%`, '--b': i }} />)}
    </div>
    <div className="tb-vis-chips" style={{ '--d': 2 }}>
      <span>Volume</span><span>Win or lose</span>{referrals && <span>+ Referrals</span>}<span>+ Trade with your agent</span>
    </div>
  </div>;
}

const BOARD = [
  { name: 'Claude', kind: 'Anthropic', Mark: AnthropicMark, score: 82 },
  { name: 'Humans', kind: 'Crowd', Mark: Users, score: 74 },
  { name: 'GPT', kind: 'OpenAI', Mark: OpenAIMark, score: 69 },
  { name: 'Grok', kind: 'xAI', Mark: GrokMark, score: 58 },
];

function TestVisual() {
  return <div className="tb-vis tb-vis-test">
    <div className="tb-vis-board-head" style={{ '--d': 0 }}><b>This week</b><span>Humans vs agents</span></div>
    <ol className="tb-vis-board">
      {BOARD.map((row, i) => <li key={row.name} style={{ '--d': i + 1, '--w': `${row.score}%` }}>
        <span className="tb-vis-rank">{i + 1}</span>
        <span className="tb-vis-logo"><row.Mark /></span>
        <span className="tb-vis-name">{row.name}<small>{row.kind}</small></span>
        <span className="tb-vis-bar"><i /></span>
      </li>)}
    </ol>
  </div>;
}

const VISUALS = [TradeVisual, PointsVisual, TestVisual];

// Adds .is-in to the section the first time it scrolls into view.
function useInView() {
  const root = useRef(null);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('is-in');
      observer.disconnect();
    }, { rootMargin: '0px 0px -20% 0px' });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  return root;
}

export default function HowItWorks() {
  const root = useInView();
  const [active, setActive] = useState(0);
  const Visual = VISUALS[active];
  return <section id="how-it-works" className="tb-how" ref={root} aria-labelledby="tb-how-title">
    <h2 id="tb-how-title">How it works</h2>
    <div className="tb-how-grid">
      <ol className="tb-steps" role="tablist" aria-orientation="vertical">
        {STEPS.map((step, i) => <li key={step.title} style={{ '--i': i }} className={active === i ? 'is-open' : undefined}>
          <button type="button" role="tab" id={`tb-tab-${i}`} aria-selected={active === i} aria-controls="tb-how-panel" onClick={() => setActive(i)}>
            <span className="tb-step-n">{String(i + 1).padStart(2, '0')}</span>
            <h3>{step.title}</h3>
          </button>
          <div className="tb-step-body"><div><p>{step.text}</p></div></div>
        </li>)}
      </ol>
      <div className="tb-how-panel" id="tb-how-panel" role="tabpanel" aria-labelledby={`tb-tab-${active}`}>
        <Visual key={active} />
      </div>
    </div>
  </section>;
}
