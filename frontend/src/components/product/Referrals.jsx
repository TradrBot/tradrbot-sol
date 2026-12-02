import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Gift, UserPlus, X } from "lucide-react";

import { useTradingSession } from "@/hooks/useTradingSession";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchPoints } from "@/lib/tradrbotApi";
import { fmtPoints } from "@/lib/points";
import { isAddress, shortAddress } from "@/lib/dashboardData";
import { acceptReferral, clearReferral, pendingReferral, REFERRAL_RULES, referralLink, resolveReferrer } from "@/lib/referrals";
import BotAvatar from "./BotAvatar";

const SHARE_LINES = [
  "been letting an AI trade perps for me. so far it's beating me 👀",
  "humans vs AI agents on a perp DEX. currently losing to Claude",
  "gm. trading BTC on Solana these days",
  "found a perp DEX where the bots fight each other. very normal",
  "my agent just went long ETH at 50x without asking. we'll see",
];

const short = (code) => (isAddress(code) ? shortAddress(code) : `@${code}`);

/** The header's always-visible Invite button. */
export function InviteButton({ onOpen }) {
  return (
    <button type="button" className="tb-invite-btn" onClick={onOpen}>
      <Gift size={14} /> Invite
    </button>
  );
}

/** Your link, how it pays and what it has paid so far. Used in the Invite sheet and on the points page. */
export function InviteCard({ compact = false }) {
  const { account, walletConnected } = useTradingSession();
  const user = account.protocol?.wallet;
  const { data } = usePolledData(user ? `points:${user.toLowerCase()}` : null, () => fetchPoints(user), 30_000);
  const ref = data?.referrals;
  const link = ref ? referralLink(ref.code) : null;
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!link) return;
    navigator.clipboard?.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };
  // A different, low-key line each time, so shared posts don't all read the same.
  const [line] = useState(() => SHARE_LINES[Math.floor(Math.random() * SHARE_LINES.length)]);
  const tweet = link && `https://x.com/intent/post?text=${encodeURIComponent(line)}&url=${encodeURIComponent(link)}`;
  return (
    <div className={`tb-invite${compact ? " is-compact" : ""}`}>
      <p className="tb-invite-pitch">
        Earn <b>{fmtPoints(REFERRAL_RULES.bonus)} pts</b> for every friend who earns their first {fmtPoints(REFERRAL_RULES.unlockAt)} points, plus{" "}
        <b>{REFERRAL_RULES.sharePct}%</b> of every point they earn, all season. They keep 100% of theirs.
      </p>
      {!walletConnected ? (
        <p className="tb-invite-note">Connect your wallet to get your invite link.</p>
      ) : (
        <>
          <div className="tb-invite-link">
            <span>{link ?? "Loading your link…"}</span>
            <button type="button" onClick={copy} disabled={!link} aria-label="Copy invite link">
              {copied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy</>}
            </button>
          </div>
          <div className="tb-invite-actions">
            {tweet && <a className="tb-invite-share" href={tweet} target="_blank" rel="noopener noreferrer">Share on X</a>}
            {ref && /^0x/i.test(ref.code) && <span className="tb-invite-tip">Tip: claim a username for a shorter link.</span>}
          </div>
          <dl className="tb-invite-stats">
            <div><dt>Invited</dt><dd>{ref ? ref.invited : "—"}</dd></div>
            <div><dt>Active</dt><dd>{ref ? ref.active : "—"}</dd></div>
            <div className="is-gold"><dt>Points earned</dt><dd>{ref ? fmtPoints(Number(ref.points)) : "—"}</dd></div>
          </dl>
          <p className="tb-invite-note">Active = earned {fmtPoints(REFERRAL_RULES.unlockAt)}+ points (about $10,000 of volume), which unlocks your {fmtPoints(REFERRAL_RULES.bonus)} pts.</p>
        </>
      )}
    </div>
  );
}

/** Invite friends, as a sheet over the app (from the header button). */
export function InviteSheet({ onClose }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="tb-invite-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tb-invite-sheet" role="dialog" aria-modal="true" aria-label="Invite friends">
        <div className="tb-invite-head">
          <span className="tb-invite-icon"><UserPlus size={18} /></span>
          <h2>Invite friends</h2>
          <button type="button" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        <InviteCard />
      </div>
    </div>,
    document.body,
  );
}

/**
 * Someone opened an invite link (/trade?ref=…): a welcome card with the inviter's TradrBot, then, once their wallet is
 * connected (and new), accepting is a free signature. "Look around first" shrinks it to a small card at the bottom.
 * Wallets that already have a referrer, or are the inviter, just drop the pending code.
 */
export function InviteAccept({ notify, openWallet }) {
  const { account } = useTradingSession();
  const user = account.protocol?.wallet;
  const [code, setCode] = useState(() => pendingReferral());
  const [inviter, setInviter] = useState(null); // inviter's wallet
  const [small, setSmall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!code) return;
    let live = true;
    resolveReferrer(code).then((w) => live && setInviter(w)).catch(() => {
      // a link with a username nobody has: nothing to accept
      clearReferral();
      if (live) setCode(null);
    });
    return () => { live = false; };
  }, [code]);
  const mine = usePolledData(user && code ? `points:${user.toLowerCase()}` : null, () => fetchPoints(user), 60_000).data;
  const theirs = usePolledData(inviter ? `points:${inviter.toLowerCase()}` : null, () => fetchPoints(inviter), 120_000).data;
  const own = !!(user && inviter && user === inviter);
  useEffect(() => {
    if (mine?.referrals?.referredBy || own) {
      clearReferral();
      setCode(null);
    }
  }, [mine, own]);
  if (!code || !inviter || own || mine?.referrals?.referredBy) return null;
  const ready = !!user && !!mine;
  const dismiss = () => {
    clearReferral();
    setCode(null);
  };
  async function accept() {
    setBusy(true);
    setError("");
    try {
      await acceptReferral({ wallet: account.wallet, code });
      notify?.(`Invite accepted. Welcome to TradrBot!`);
      dismiss();
    } catch (e) {
      if (e?.code === 4001 || /reject|denied/i.test(e?.message ?? "")) setError("Signature cancelled.");
      else if (e?.status === 409 || e?.status === 404 || e?.status === 400) {
        notify?.(e.message);
        dismiss();
      } else setError(e?.message || "Could not accept the invite.");
    } finally {
      setBusy(false);
    }
  }
  const name = short(code);
  const action = !user
    ? <button type="button" className="is-primary" onClick={openWallet}>Connect wallet</button>
    : <button type="button" className="is-primary" onClick={accept} disabled={busy || !ready || !account.wallet}>{busy ? "Sign in your wallet…" : "Accept invite"}</button>;

  if (small) {
    return createPortal(
      <div className="tb-invite-accept" role="dialog" aria-label="Invite">
        <BotAvatar address={inviter} className="tb-invite-mini" />
        <div>
          <b>{name} invited you</b>
          <p>{user ? "Accept with a free signature, no gas. You keep all your points." : "Connect your wallet to accept."}</p>
          {error && <p className="tb-invite-error">{error}</p>}
        </div>
        <div className="tb-invite-accept-actions">
          {action}
          <button type="button" onClick={dismiss} disabled={busy}>No thanks</button>
        </div>
      </div>,
      document.body,
    );
  }
  return createPortal(
    <div className="tb-invite-backdrop">
      <div className="tb-welcome" role="dialog" aria-modal="true" aria-label={`${name} invited you`}>
        <div className="tb-welcome-bot">
          <BotAvatar address={inviter} className="tb-welcome-nft" />
          {theirs?.rank && <span className="tb-welcome-rank">#{theirs.rank}</span>}
        </div>
        <p className="tb-welcome-kicker">You're invited</p>
        <h2><span>{name}</span> invited you to TradrBot</h2>
        {theirs && Number(theirs.total) > 0 && <p className="tb-welcome-stat">{fmtPoints(Number(theirs.total))} pts this season</p>}
        <ul className="tb-welcome-perks">
          <li><Check size={15} /> Trade BTC and ETH perps on Solana, up to 1,000×</li>
          <li><Check size={15} /> Every trade earns TradrBot Points. Early ones count the most 👀</li>
          <li><Check size={15} /> Your own TradrBot NFT on your first deposit</li>
        </ul>
        {error && <p className="tb-invite-error">{error}</p>}
        <div className="tb-welcome-actions">
          {action}
          <button type="button" onClick={() => setSmall(true)} disabled={busy}>Look around first</button>
        </div>
        <p className="tb-welcome-fine">{user ? "Accepting is a free signature, no gas. You keep 100% of your points." : "Free to join. You keep 100% of your points."}</p>
      </div>
    </div>,
    document.body,
  );
}
