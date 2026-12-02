import { useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";

import { useTradingSession } from "@/hooks/useTradingSession";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchTweets, submitTweet } from "@/lib/tradrbotApi";
import { fmtPoints } from "@/lib/points";
import { referralLink } from "@/lib/referrals";
import { sfx } from "@/lib/sfx";
import { confetti, flash, GOLD } from "@/lib/fx";

// Ready-made posts: one picked at random so they don't all read the same. {code} and the link are added.
const LINES = [
  "just went 1000× long on BTC. pray for me 🙏",
  "humans vs AI agents on a perp DEX. my bot is winning 👀",
  "trading BTC & ETH perps on Solana with up to 1000× 🔥",
  "my AI agent opened a 500× short without asking. we ride",
  "degen hours on @TradrBot 🤖📈",
];

function Wait({ until, onDone }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => { if (!left) onDone?.(); }, [left, onDone]);
  return <>{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</>;
}

/** Post on X, paste the link, earn points. */
export default function TweetCard({ referralCode }) {
  const { account, walletConnected } = useTradingSession();
  const user = account.protocol?.wallet;
  const { data, retry: refresh } = usePolledData(user ? `tweets:${user.toLowerCase()}` : null, () => fetchTweets(user), 30_000);
  const [line] = useState(() => LINES[Math.floor(Math.random() * LINES.length)]);
  const [url, setUrl] = useState("");
  const [state, setState] = useState({ busy: false, error: "", ok: "" });
  const [until, setUntil] = useState(0);
  useEffect(() => { if (data?.waitSec) setUntil(Date.now() + data.waitSec * 1000); }, [data?.waitSec]);

  const pts = data?.rules?.points ?? 250;
  const link = referralLink(referralCode ?? user ?? "");
  const name = data?.handle ? `@${data.handle}` : "TradrBot";
  const text = data ? `${line.replace("@TradrBot", name)}${line.includes("@TradrBot") || !data.handle ? "" : ` ${name}`}\n\n#${data.code}` : "";
  const intent = data && `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`;
  const waiting = until > Date.now();

  async function claim(e) {
    e.preventDefault();
    if (!url.trim() || state.busy) return;
    setState({ busy: true, error: "", ok: "" });
    try {
      const r = await submitTweet(user, url.trim());
      setState({ busy: false, error: "", ok: `+${fmtPoints(Number(r.points))} pts! Next post in ${Math.round(r.nextInSec / 60)} min.` });
      setUrl("");
      setUntil(Date.now() + r.nextInSec * 1000);
      sfx.win(3); flash(GOLD, { strength: 0.35 }); confetti();
      refresh?.();
      account.refresh?.();
    } catch (err) {
      sfx.error();
      setState({ busy: false, error: err.message || "Couldn't check that post.", ok: "" });
    }
  }

  return (
    <div className="tb-tweet">
      <p className="tb-invite-pitch">
        Post about TradrBot on X and earn <b>{fmtPoints(pts)} pts</b> per post. One every {Math.round((data?.rules?.cooldownSec ?? 600) / 60)} minutes, <b>no cap</b>.
      </p>
      {!walletConnected ? (
        <p className="tb-invite-note">Connect your wallet to get your code.</p>
      ) : data && !data.eligible ? (
        <p className="tb-invite-note">Make your first trade to unlock points for posting.</p>
      ) : (
        <>
          <ol className="tb-tweet-steps">
            <li>
              <span>1</span>
              <div>
                <b>Post it</b> with your code <code>#{data?.code ?? "…"}</code>
                <div><a className="tb-invite-share" href={intent || undefined} target="_blank" rel="noopener noreferrer" aria-disabled={!intent}>Post on X</a></div>
              </div>
            </li>
            <li>
              <span>2</span>
              <form onSubmit={claim}>
                <b>Paste the link</b> of your post
                <div className="tb-invite-link">
                  <input type="url" inputMode="url" placeholder="https://x.com/you/status/…" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Link to your post on X" />
                  <button type="submit" disabled={!url.trim() || state.busy || waiting}>
                    {state.busy ? <Loader2 size={14} className="animate-spin" /> : waiting ? <Wait until={until} onDone={() => setUntil(0)} /> : <>Claim {fmtPoints(pts)}</>}
                  </button>
                </div>
              </form>
            </li>
          </ol>
          {state.ok && <p className="tb-tweet-ok" role="status"><Check size={14} /> {state.ok}</p>}
          {state.error && <p className="tb-tweet-error" role="alert">{state.error}</p>}
          <dl className="tb-invite-stats">
            <div><dt>Posts</dt><dd>{data ? data.count : "—"}</dd></div>
            <div className="is-gold"><dt>Points earned</dt><dd>{data ? fmtPoints(Number(data.points)) : "—"}</dd></div>
          </dl>
          <p className="tb-invite-note">The post must stay public and include your code. Each post counts once; spam accounts lose their points.</p>
        </>
      )}
    </div>
  );
}
