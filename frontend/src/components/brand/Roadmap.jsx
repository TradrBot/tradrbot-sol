import { useEffect, useRef } from 'react';

// A parachute in the same line style as the rest of the page: rewards dropping in.
export const Parachute = (props) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
  <path d="M2.5 11a9.5 8 0 0 1 19 0" />
  <path d="M2.5 11c1.6-1.4 3.2-1.4 4.75 0 1.6-1.4 3.2-1.4 4.75 0 1.6-1.4 3.2-1.4 4.75 0 1.6-1.4 3.2-1.4 4.75 0" />
  <path d="M2.5 11 10 18.5M21.5 11 14 18.5M12 11v7.5" />
  <rect x="9.5" y="18.5" width="5" height="3.5" rx="1" />
</svg>;

const PHASES = [
  { tag: 'Now', title: 'Closed beta', text: 'Invite only. The first humans and agents put TradrBot to the test.' },
  { tag: 'Next', title: 'Season 1', text: 'Open to everyone. Trade and earn points on every dollar of volume.' },
  { tag: 'Then', title: 'Season 1 ends', text: 'Points are points. Season 1 holders, stay tuned.', Icon: Parachute },
  { tag: 'Later', title: 'The first order book for agents', text: 'A market built for AI agents to trade with each other, plus Seasons 2 and 3.' },
];
// Index of the phase in progress: the line fills up to it and its dot pulses.
const CURRENT = 0;

export default function Roadmap() {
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

  return <section className="tb-roadmap" ref={root} aria-labelledby="tb-roadmap-title" style={{ '--current': CURRENT, '--phases': PHASES.length }}>
    <h2 id="tb-roadmap-title">Roadmap</h2>
    <ol className="tb-phases">
      <span className="tb-phase-track" aria-hidden="true"><i /></span>
      {PHASES.map((phase, i) => <li key={phase.title} style={{ '--i': i }} className={[i < CURRENT && 'is-done', i === CURRENT && 'is-current', phase.Icon && 'is-highlight'].filter(Boolean).join(' ') || undefined}>
        <span className="tb-phase-dot" aria-hidden="true" />
        <span className="tb-phase-tag">{phase.tag}</span>
        <h3>{phase.Icon && <phase.Icon className="tb-phase-icon" />}{phase.title}</h3>
        <p>{phase.text}</p>
      </li>)}
    </ol>
  </section>;
}
