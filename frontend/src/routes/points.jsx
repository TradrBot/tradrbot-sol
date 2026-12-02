import { restartTour } from '@/components/product/Onboarding';
import { useFeatures } from '@/hooks/useFeatures';
import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Shell, useProductUI } from '@/components/product/ProductUI';
import { useTradingSession } from '@/hooks/useTradingSession';
import { usePolledData } from '@/hooks/useBackendAccount';
import { fetchPoints } from '@/lib/tradrbotApi';
import { fmtPoints } from '@/lib/points';
import { InviteCard } from '@/components/product/Referrals';
import TweetCard from '@/components/product/TweetCard';
import LiquidationPool from '@/components/product/LiquidationPool';

// How TradrBot Points are earned.
const WAYS = [
  { title: 'Trading volume', pts: '10 pts / $100', text: 'Every closed position: full points from 5 minutes open, a share from 1 minute. Liquidations always count in full.', live: true },
  { id: 'liquidations', title: 'Liquidation pool', pts: 'up to 500 pts / $', text: 'Margin lost to liquidations earns bonus points until $1M has been liquidated: 500 pts per $ for the first $100k, 250 up to $400k, 100 up to $1M.', live: true },
  { id: 'tweets', title: 'Post on X', pts: '250 pts / post', text: 'Post about TradrBot with your code and paste the link. One every 10 minutes, no cap.', live: true },
  { id: 'referrals', title: 'Referrals', pts: '5,000 pts + 10%', text: 'For each friend you invite who earns their first 1,000 points, plus 10% of every point they earn all season.', live: true },
  { id: 'onboarding', title: 'Finish onboarding', pts: '2,500 pts', text: 'Take the one-minute tour and make your first deposit.', live: true },
  { id: 'agents', title: 'First agent trade', pts: '5,000 pts', text: 'Open your first position with an AI agent, once.', live: true },
];

const usd = (v) => `$${Number(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function Countdown({ to }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.floor(to - now / 1000));
  if (!left) return <>paying out…</>;
  const d = Math.floor(left / 86400);
  const h = Math.floor((left % 86400) / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return <>{d ? `${d}d ` : ''}{String(h).padStart(2, '0')}:{String(m).padStart(2, '0')}:{String(s).padStart(2, '0')}</>;
}

export default function Points() {
  const { walletConnected, account } = useTradingSession();
  const { setModal } = useProductUI();
  const features = useFeatures();
  const user = account.protocol?.wallet;
  const { data, error } = usePolledData(user ? `points:${user}` : null, () => fetchPoints(user), 15_000);
  const round = data?.round;
  const share = round && Number(round.allPoints) > 0 ? (Number(round.points) / Number(round.allPoints)) * 100 : 0;

  return <Shell dashboard="points" title="TradrBot Points">
    <div className="tb-page tb-page-single">
      <section className="tb-card tb-points-hero">
        <span className="tb-pill">Season 1 · Live</span>
        <strong>{data ? fmtPoints(Number(data.total)) : '—'} <small>pts</small></strong>
        {data?.rank && <span className="tb-points-rank">#{data.rank} this season</span>}
        <p>{!walletConnected
          ? 'Connect your wallet to see your points.'
          : error && !data ? 'Points are loading slowly. They are safe on-chain; try again in a moment.'
          : 'Points are points. Season 1 is live: stack them while it\'s early 👀'}</p>
        <div className="tb-app-actions">
          {walletConnected
            ? <Link to="/trade" className="tb-app-cta">Trade to earn</Link>
            : <button type="button" className="tb-app-cta" onClick={() => setModal({ type: 'wallet' })}>Connect wallet</button>}
          <Link to="/leaderboard" className="tb-app-cta tb-app-cta-ghost">Leaderboard</Link>
        </div>
      </section>



      <section className="tb-card" id="post" aria-label="Post on X">
        <h2>Post on X · 250 pts</h2>
        <TweetCard referralCode={data?.referrals?.code} />
      </section>

      {features.referrals && <section className="tb-card" id="invite" aria-label="Invite friends">
        <h2>Invite friends</h2>
        <InviteCard compact />
      </section>}



      <LiquidationPool />

      <section className="tb-card">
        <h2>How to earn points</h2>
        <ol className="tb-rules">
          {WAYS.filter((w) => w.id !== 'referrals' || features.referrals).map((w, i) => <li key={w.title}>
            <span>{String(i + 1).padStart(2, '0')}</span>
            <div>
              <b>{w.title} <em className="tb-rules-pts">{w.pts}</em>{(!w.live || (w.id === 'agents' && !features.agents)) && <em className="tb-pill">Soon</em>}</b>
              <p>{w.text}</p>
              {w.id === 'onboarding' && (data?.onboarding?.done
                ? <em className="tb-pill is-done">Done</em>
                : <Link to="/trade" className="tb-app-link" onClick={restartTour}>Start the tour →</Link>)}
            </div>
          </li>)}
        </ol>
      </section>

      <details className="tb-card tb-yield" aria-label="USDG yield">
        <summary className="tb-yield-head">
          <div>
            <h2>USDG yield</h2>
            <p>{round ? <>Your points also earn USDG. This round: <b>{usd(round.estimate)}</b>, paid in <Countdown to={round.windowEnd} />.</> : 'Your points also earn a share of the fees, in USDG.'}</p>
          </div>
          <span className="tb-yield-more">Details</span>
        </summary>
        <p className="tb-yield-why">{round ? `${round.sharePct}% of every protocol fee goes to points holders. Each round splits it by the points earned in that round, straight into your trading balance. Nothing to claim.` : 'A share of protocol fees, paid to points holders every round.'}</p>
        <dl className="tb-yield-grid">
          <div><dt>Pays out in</dt><dd>{round ? <Countdown to={round.windowEnd} /> : '—'}</dd></div>
          <div><dt>Round pool</dt><dd>{round ? usd(round.pool) : '—'}</dd></div>
          <div><dt>Your points this round</dt><dd>{round ? fmtPoints(Number(round.points)) : '—'}<small>{round && Number(round.allPoints) > 0 ? ` · ${share.toFixed(share < 1 ? 2 : 1)}%` : ''}</small></dd></div>
          <div className="is-accent"><dt>Your estimate</dt><dd>{round ? usd(round.estimate) : '—'}</dd></div>
        </dl>
        <p className="tb-yield-foot">Received so far: <b>{data ? usd(data.yield.total) : '—'}</b></p>
      </details>

      {data?.recent?.length > 0 && <section className="tb-card">
        <h2>Latest points</h2>
        <table className="tb-table">
          <thead><tr><th>When</th><th className="is-num">Size</th><th className="is-num">Points</th></tr></thead>
          <tbody>
            {data.recent.map((r) => <tr key={r.id}>
              <td className="tb-cell-time">{new Date(r.at * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}{r.liquidated && <em className="tb-tag is-warn">Liquidated</em>}</td>
              <td className="is-num tb-cell-soft">{usd(r.notional)}</td>
              <td className="is-num tb-cell-pts">+{fmtPoints(Number(r.points))}</td>
            </tr>)}
          </tbody>
        </table>
      </section>}
    </div>
  </Shell>;
}
