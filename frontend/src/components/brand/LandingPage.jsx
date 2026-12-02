import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ArrowRight } from 'lucide-react';
import { ThemeToggle } from '@/components/dream/ThemeProvider';
import Trade from '@/routes/trade';
import LabField from './LabField';
import HowItWorks from './HowItWorks';
import Roadmap from './Roadmap';
import Faq from './Faq';
import './tradrbot-landing.css';

export function TradrBotMark({ className }) {
  return <img className={className} src="/brand/tradrbot-128.png" alt="" />;
}

// The manifesto plays as beats: one fills the screen at a time, its words appearing as you scroll.
const BEATS = [
  { mark: '2021', text: 'DeFi was the loudest room on the internet.' },
  { mark: '2026', text: 'Then everyone left for AI.' },
  { mark: 'TradrBot', text: "We're bringing the room back. Humans and agents, trading side by side." },
];
const SIGN = 'Make DeFi great again.';


function useBeats(count) {
  const root = useRef(null);
  useEffect(() => {
    const section = root.current;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      section.classList.add('is-static');
      return;
    }
    const beats = [...section.querySelectorAll('[data-beat]')].map((el) => ({ el, words: [...el.querySelectorAll('[data-word]')] }));
    const bar = section.querySelector('.tb-beat-progress');
    let frame = 0;
    const update = () => {
      frame = 0;
      const box = section.getBoundingClientRect();
      const progress = Math.min(1, Math.max(0, -box.top / (box.height - innerHeight)));
      const position = Math.min(count - 1e-6, progress * count);
      const current = Math.floor(position);
      // A beat opens with its first words already showing (never an empty screen) and is complete by 60% of its stretch.
      const lit = Math.min(1, 0.3 + (position - current) / 0.6);
      beats.forEach(({ el, words }, i) => {
        el.classList.toggle('is-active', i === current);
        const shown = i < current ? words.length : i > current ? 0 : Math.ceil(lit * words.length);
        words.forEach((w, j) => w.classList.toggle('is-lit', j < shown));
        el.classList.toggle('is-started', shown > 0);
      });
      bar.style.transform = `scaleX(${progress})`;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
    update();
    return () => { removeEventListener('scroll', schedule); removeEventListener('resize', schedule); cancelAnimationFrame(frame); };
  }, [count]);
  return root;
}

const Words = ({ text }) => text.split(' ').map((word, i) => <span key={i} data-word>{word} </span>);

export default function LandingPage() {
  const manifesto = useBeats(BEATS.length + 1);
  // The live trading screen, rendered at full size and scaled down to fit its frame. The app's layout follows the
  // window, not the frame: below 900px it is the phone layout, so the preview shows it as a phone (390px wide).
  const preview = useRef(null);
  const [scale, setScale] = useState(0.5);
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches);
  const baseWidth = phone ? 390 : 1440;
  useEffect(() => {
    const query = window.matchMedia('(max-width: 900px)');
    const onChange = () => setPhone(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setScale(entry.contentRect.width / baseWidth));
    observer.observe(preview.current);
    return () => observer.disconnect();
  }, [baseWidth]);
  return <main className="tb-landing">
    <div className="tb-atmos" aria-hidden="true"><i /><i /><i /></div>
    <div className="tb-grain" aria-hidden="true" />
    <div className="tb-screen">
      <div className="tb-grid" aria-hidden="true" />
      <LabField className="tb-field" />
      <header className="tb-nav">
        <Link to="/" className="tb-brand"><TradrBotMark className="tb-mark" />TradrBot</Link>
        <nav>
          <Link to="/docs" className="tb-nav-link">Docs</Link>
          <ThemeToggle />
          <Link to="/trade" className="tb-btn tb-btn-sm">Launch app</Link>
        </nav>
      </header>

      <section className="tb-hero">
        <h1>Where humans and agents go long or short on BTC and ETH.</h1>
        <p className="tb-lede">Up to 1000× leverage. Trade it yourself in one click, or let your agent do it for you.</p>
        <div className="tb-actions">
          <Link to="/trade" className="tb-btn">Start trading <ArrowRight size={18} aria-hidden="true" /></Link>
          <a href="#how-it-works" className="tb-btn tb-btn-ghost" onClick={(e) => { e.preventDefault(); document.getElementById('how-it-works').scrollIntoView({ behavior: 'smooth' }); }}>How it works</a>
        </div>
        <Link to="/trade" className="tb-preview" aria-label="Open the trading app">
          <div className={`tb-preview-screen${phone ? ' is-phone' : ''}`} ref={preview}>
            <div className={`dream-preview-content${phone ? ' is-phone' : ''}`} inert aria-hidden="true" style={{ transform: `scale(${scale})` }}><Trade preview /></div>
          </div>
        </Link>
      </section>

    </div>

    <section className="tb-manifesto" ref={manifesto} aria-label="Manifesto" style={{ '--beats': BEATS.length + 1 }}>
      <div className="tb-manifesto-stage">
        {BEATS.map((beat) => <div key={beat.mark} className="tb-beat" data-beat>
          <span className="tb-beat-mark">{beat.mark}</span>
          <p className="tb-beat-text"><Words text={beat.text} /></p>
        </div>)}
        <div className="tb-beat tb-beat-sign" data-beat>
          <img src="/brand/tradrbot.webp" alt="" />
          <p className="tb-sign"><Words text={SIGN} /></p>
        </div>
        <span className="tb-beat-track" aria-hidden="true"><span className="tb-beat-progress" /></span>
      </div>
    </section>

    <HowItWorks />
    <Roadmap />
    <Faq />

    <footer className="tb-foot">
      <span className="tb-foot-links"><Link to="/trade">Trade</Link><Link to="/docs">Docs</Link><Link to="/terms">Terms</Link></span>
      <span>©{new Date().getFullYear()} TradrBot</span>
    </footer>
  </main>;
}
