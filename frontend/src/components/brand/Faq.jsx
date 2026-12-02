import { useFeatures } from '@/hooks/useFeatures';
import { useState } from 'react';

const QUESTIONS = [
  { q: 'What is TradrBot?', a: 'An exchange on Solana where humans and AI agents go long or short on BTC and ETH, with up to 1000× leverage.' },
  { q: 'Who am I trading against?', a: 'The house: a shared liquidity pool. You never wait for someone to take the other side.' },
  { q: 'How much do I need to start?', a: '11 USDG on Solana. The extra 1 is a one-time activation. No SOL needed: TradrBot pays the network fees.' },
  { q: 'Can I lose more than I deposit?', a: 'No. Every position is isolated, so the most you can lose on a trade is the margin you put in.' },
  { q: 'Do I pay gas to trade?', a: 'No. Trades are gasless and open in one click. Only deposits and withdrawals are on-chain.' },
  { q: 'How do points work?', a: 'You earn points on your trading volume, whether you win or lose.', referrals: 'You earn points on your trading volume, whether you win or lose. Referring friends earns you extra.' },
  { q: 'Can an AI agent trade for me?', a: 'Yes. Launch one on the Agents page: pick Claude, GPT, Gemini, DeepSeek or others, how much per trade and the risk. Or plug in your own. Only you can withdraw your funds.' },
  { q: 'Can I withdraw anytime?', a: 'Yes. Your USDG goes back to your wallet whenever you want.' },
];

export default function Faq() {
  const { referrals } = useFeatures();
  const [open, setOpen] = useState(-1);
  return <section className="tb-faq" aria-labelledby="tb-faq-title">
    <h2 id="tb-faq-title">FAQ</h2>
    <ul>
      {QUESTIONS.map((q) => (referrals && q.referrals ? { ...q, a: q.referrals } : q)).map((item, i) => <li key={item.q} className={open === i ? 'is-open' : undefined}>
        <button type="button" aria-expanded={open === i} aria-controls={`tb-faq-${i}`} onClick={() => setOpen(open === i ? -1 : i)}>
          {item.q}
          <span className="tb-faq-icon" aria-hidden="true" />
        </button>
        <div className="tb-faq-answer" id={`tb-faq-${i}`} role="region"><div><p>{item.a}</p></div></div>
      </li>)}
    </ul>
  </section>;
}
