import { createPortal } from "react-dom";
import { useFeatures } from "@/hooks/useFeatures";
import { ProductUIContext } from "./ProductUIContext";
import { useContext, useId, useState, useRef, useEffect } from "react";
import BotRevealWatcher from "./BotReveal";
import { PointsBurst, PointsChip } from "./Points";
import { InviteAccept, InviteButton, InviteSheet } from "./Referrals";
import Onboarding, { restartTour, tourAfterSignIn } from "./Onboarding";
import BonusWatcher from "./BonusWatcher";
import { LiquidationBoostChip, LiquidationPoolLine } from "./LiquidationPool";
import { Link, useLocation } from "@tanstack/react-router";
import {
  X,
  ArrowUpRight,
  HelpCircle,
  Copy,
  Download,
  Menu,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Wallet,
  Check,
  KeyRound,
  BookOpen,
  LogOut,
  ShieldCheck,
  Moon,
  Sparkles,
  Volume2,
  ScrollText,
  Mail,
} from "lucide-react";
import { useTradingSession } from "@/hooks/useTradingSession";
import { TradrBotMark } from "@/components/brand/LandingPage";
import { drawShareCard } from "@/lib/shareCard";
import { money } from "@/lib/protocolModel";
import CollateralIcon from "@/components/product/CollateralIcon";
import { ThemeToggle } from '@/components/dream/ThemeProvider';
import SoundToggle from './SoundToggle';
import { claimUsername, fetchPoints, fetchProfile, fetchProfileByUsername } from "@/lib/tradrbotApi";
import { connectWallet, watchWallets } from "@/lib/wallets";
import { loginWithEmailCode, loginWithSocial, PRIVY_APP_ID, sendEmailCode } from "@/lib/emailLogin";
import { acceptCall, pendingCall } from "@/lib/calls";
import { API_URL, CLUSTER, NETWORK_NAME, TESTNET, claimTestUsdg } from "@/lib/backend";
// Wallet and social in-app browsers: no file downloads there.
const IN_APP_BROWSER = typeof navigator !== "undefined" && /OKApp|OKEx|MetaMaskMobile|Trust|TokenPocket|Bitget|Phantom|Solflare|Backpack|CoinbaseWallet|Telegram|Instagram|FBAN|FBAV|Twitter|; wv\)/i.test(navigator.userAgent);
import { TRUSTED } from "@/lib/tradrbotClient";
import BotAvatar, { useBotImage } from "@/components/product/BotAvatar";
import { usePolledData } from "@/hooks/useBackendAccount";

// Same rule as the profiles API: 3-24 lowercase letters, numbers, ".", "-" or "_", starting with a letter or number.
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,23}$/;
export function usernameError(error) {
  if (error?.code === 4001) return "Signature cancelled in your wallet.";
  return {
    INVALID_USERNAME: error?.message || "Use 3–24 lowercase letters, numbers, dots, hyphens or underscores.",
    USERNAME_TAKEN: "This username is already taken. Try another one.",
    INVALID_SIGNATURE: "The signature does not belong to the connected wallet. Sign again with that wallet.",
    CHALLENGE_EXPIRED: "The signature request expired. Save again to sign a new one.",
    CHANGE_TOO_SOON: error?.message || "You can change your username once every 24 hours.",
    RATE_LIMITED: "Too many attempts. Wait a minute and try again.",
  }[error?.code] || error?.message || "The username could not be saved. Try again.";
}
export const useProductUI = () => useContext(ProductUIContext);
export function ProductUIProvider({ children }) {
  const [modal, showModal] = useState(null);
  const [notice, setNotice] = useState("");
  // "Connect": with Privy, first a choice between email/Google and a wallet.
  const setModal = (next) => showModal(next?.type === "wallet" && PRIVY_APP_ID && !next.direct ? { type: "connect" } : next);
  const { account } = useTradingSession();
  const [language, setLanguage] = useState("en");
  const features = useFeatures(); // launch switches: referrals, NFTs, agents
  // Notices from outside React, and the return from Google / X signed in (same welcome as the other sign-ins).
  useEffect(() => {
    const onNotice = (e) => setNotice(String(e.detail ?? ""));
    const onSignedIn = () => { setNotice("Signed in. Your TradrBot wallet is ready."); tourAfterSignIn(); };
    addEventListener("tb:notice", onNotice);
    addEventListener("tb:signed-in", onSignedIn);
    return () => { removeEventListener("tb:notice", onNotice); removeEventListener("tb:signed-in", onSignedIn); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 4200);
    return () => clearTimeout(timer);
  }, [notice]);
  // Sheets are modal <dialog>s, drawn in the browser's top layer above everything else: a plain toast would sit
  // under an open sheet, so an error said while it is open (a deposit, the faucet) was never seen. The toast is a
  // popover in the same top layer, raised again each time it speaks so it lands above whatever sheet is open now.
  const toastRef = useRef(null);
  useEffect(() => {
    const el = toastRef.current;
    if (!el?.showPopover) return;
    try {
      if (el.matches(":popover-open")) el.hidePopover();
      el.showPopover();
    } catch {
      /* no popover support: it shows as a normal fixed toast */
    }
  }, [notice]);
  return (
    <ProductUIContext.Provider
      value={{ modal, setModal, notice, notify: setNotice, language, setLanguage }}
    >
      {children}
      {modal && <Modal key={modal.type} value={modal} close={() => showModal(null)} />}
      <LiquidationNotices />
      <PointsBurst />
      <BonusWatcher />
      {features.referrals && <InviteAccept notify={setNotice} openWallet={() => setModal({ type: "wallet" })} />}
      <Onboarding />
      {features.nft && <BotRevealWatcher address={account.protocol?.wallet} activated={account.activated === true} blocked={!!modal} />}
      <div ref={toastRef} popover="manual" role="status" className={`pm-toast ${notice ? "is-visible" : ""}`}>
        {notice}
      </div>
    </ProductUIContext.Provider>
  );
}
/** "Your BTC long was liquidated at $X": one card per liquidation since the page opened, until dismissed. */
function LiquidationNotices() {
  const { account } = useTradingSession();
  if (!account.liquidations?.length) return null;
  return (
    <div className="tb-liq-notices">
      {account.liquidations.map((h) => (
        <div key={h.id} className="tb-liq-notice" role="alert">
          <strong>Your {h.symbol.replace("-PERP", "")} {h.side} was liquidated at ${money(h.exit)}.</strong>
          <button type="button" aria-label="Dismiss" onClick={() => account.dismissLiquidation(h.id)}><X size={15} /></button>
          <p>{money(h.margin)} USDG of margin lost. It stays in your history. <LiquidationPoolLine /></p>
        </div>
      ))}
    </div>
  );
}
// Where a trader goes. Proof of reserves lives in the menu and the docs.
const NAV = [
  ["Trade", "/trade"],
  ["Agents", "/agents"],
  ["Leaderboard", "/leaderboard"],
  ["Points", "/points"],
  ["Profile", "/profile"],
];
const LABELS = {
  en: ["Trade", "Agents", "Leaderboard", "Points", "Profile"],
  es: ["Operar", "Agentes", "Leaderboard", "Puntos", "Perfil"],
  pt: ["Operar", "Agentes", "Leaderboard", "Pontos", "Perfil"],
  zh: ["交易", "智能体", "排行", "积分", "资料"],
};
export function Header() {
  const { walletConnected, walletAddress, account, username } = useTradingSession();
  const { pathname } = useLocation();
  const { setModal, language } = useProductUI();
  const [inviteOpen, setInviteOpen] = useState(false);
  const features = useFeatures();
  return (
    <header className="pd-header">
      {inviteOpen && <InviteSheet onClose={() => setInviteOpen(false)} />}
      <Link to="/" className="pd-header-brand tb-app-brand" aria-label="TradrBot home">
        <TradrBotMark className="tb-app-mark" />
        <span>TradrBot</span>
      </Link>
      <nav className="pd-header-nav" aria-label="Main navigation">
        {NAV.map(([name, to], i) => (
          <Link
            key={to}
            to={to}
            aria-label={name}
            aria-current={pathname === to ? "page" : undefined}
          >
            {LABELS[language][i]}
            {to === "/agents" && !features.agents && <em className="pd-nav-soon">Soon</em>}
          </Link>
        ))}
      </nav>
      <div className="pd-header-actions">
        <LiquidationBoostChip />
        {features.referrals && <InviteButton onOpen={() => (walletConnected ? setInviteOpen(true) : setModal({ type: "wallet" }))} />}
        {walletConnected && <PointsChip total={account.points ?? 0} />}
        {/* Not connected, there is one thing to do: connect. Deposit shows up after; withdraw and the theme live in the menu. */}
        {walletConnected && <button className="pd-header-deposit" onClick={() => setModal({ type: "deposit-trade" })}>Deposit</button>}
        {walletConnected ? (
          <Link to="/profile" className="pd-header-connected" title="Your profile" aria-current={pathname === "/profile" ? "page" : undefined}>
            <i />
            {username || (walletAddress ? `${walletAddress.slice(0,6)}…${walletAddress.slice(-4)}` : "Connected")}
          </Link>
        ) : (
          <button className="pd-header-connect" onClick={() => setModal({ type: "wallet" })}>Connect</button>
        )}
        <button
          aria-label="Settings"
          title="Settings"
          onClick={() => setModal({ type: "settings" })}
        >
          <Menu size={16} />
        </button>
      </div>
    </header>
  );
}
// Positions, history and balances come from the indexer. When it runs behind the chain, say so: otherwise a fresh
// trade, deposit or liquidation looks lost. The chain clock itself runs a few seconds behind, hence the margin.
const fetchIndexerTime = () =>
  fetch(`${API_URL}/status`, { signal: AbortSignal.timeout(8_000) })
    .then((res) => res.json())
    .then((body) => Number(Object.values(body)[0]?.block?.timestamp ?? 0));
function IndexerLagNotice() {
  const { data: blockTime } = usePolledData("indexer-status", fetchIndexerTime, 15_000);
  const behind = blockTime ? Date.now() / 1000 - blockTime : 0;
  // Only when it stays behind: two reads in a row (~15 s apart), not a single slow block or a restart blip.
  const streak = useRef({ at: null, n: 0 });
  if (blockTime !== streak.current.at) streak.current = { at: blockTime, n: behind >= 60 ? streak.current.n + 1 : 0 };
  if (behind < 60 || streak.current.n < 2) return null;
  const minutes = Math.max(1, Math.round(behind / 60));
  return (
    <div className="pm-lag-notice" role="status">
      <Loader2 size={13} className="pm-spin" aria-hidden="true" />
      <span>
        Activity is catching up: new trades, history and balances can show up to {minutes} min late. Everything is
        already settled on-chain.
      </span>
    </div>
  );
}
export function Shell({ children, title, kicker, subtitle, action, trade = false, dashboard }) {
  const pageTitle =
    { house: "Proof of reserves", token: "HOUSE", portfolio: "Profile", leaderboard: "Leaderboard" }[
      dashboard
    ] || title;
  return (
    <div
      className={`hm-workstation sky86 hm-focus pm-workstation ${trade ? "pd-trade" : ""} relative min-h-screen overflow-x-hidden`}
    >
      <main className="hm-stage">
        <div className="hm-app-window">
          <Header />
          <IndexerLagNotice />
          {dashboard && dashboard !== "public-profile" && <h1 className="sr-only">{pageTitle}</h1>}
          {title && (!dashboard || dashboard === "public-profile" || action) && (
            <div className={`pm-page-heading ${dashboard ? "pm-dashboard-heading" : ""}`}>
              {dashboard ? (
                dashboard === "public-profile" && <h1>{pageTitle}</h1>
              ) : (
                <div>
                  <span className="pm-eyebrow">{kicker || "TRADRBOT / ROBINHOOD CHAIN"}</span>
                  <h1>{title}</h1>
                  {subtitle && <p>{subtitle}</p>}
                </div>
              )}
              {action}
            </div>
          )}
          {dashboard ? (
            <div className={`pm-dashboard-content pm-dashboard-${dashboard}`}>{children}</div>
          ) : (
            children
          )}
          {!trade && !dashboard && (
            <footer className="pm-footer">
              <span>
                <i /> ROBINHOOD CHAIN · LIVE PROTOCOL DATA
              </span>
              <Link to="/docs">Docs ↗</Link>
              <Link to="/por">Proof of reserves</Link>
              <Link to="/terms">Terms</Link>
              <span>TRADRBOT / TRADING INTERFACE</span>
            </footer>
          )}
        </div>
      </main>
    </div>
  );
}
export function Panel({ title, aside, children, className = "", collapsible = false }) {
  const heading = (
    <>
      <h2>{title}</h2>
      {aside}
    </>
  );
  if (collapsible)
    return (
      <details className={`hm-panel pm-panel pm-panel-disclosure ${className}`}>
        <summary className="pm-panel-heading hm-panel-bar">{heading}</summary>
        <div className="pm-panel-body">{children}</div>
      </details>
    );
  return (
    <section className={`hm-panel pm-panel ${className}`}>
      <div className="pm-panel-heading hm-panel-bar">{heading}</div>
      <div className="pm-panel-body">{children}</div>
    </section>
  );
}
export function Metric({ label, value, detail, tone = "" }) {
  return (
    <div className={`pm-metric ${tone}`}>
      <span>
        {label}
        {detail && <Hint text={detail} />}
      </span>
      <strong>{value}</strong>
    </div>
  );
}
// Phones: a normal browser (Chrome, Safari, Brave) has no wallet inside. These links open this same page in the
// wallet app's own browser, where the wallet is there to connect.
const IS_MOBILE = typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
function walletAppLinks() {
  // Each wallet's own universal link that opens this page in its in-app browser.
  const url = encodeURIComponent(window.location.href);
  const ref = encodeURIComponent(window.location.origin);
  return [
    { name: "Phantom", href: `https://phantom.app/ul/browse/${url}?ref=${ref}` },
    { name: "Solflare", href: `https://solflare.com/ul/v1/browse/${url}?ref=${ref}` },
    { name: "Backpack", href: `https://backpack.app/ul/v1/browse/${url}?ref=${ref}` },
  ];
}
// Help bubble: drawn in a portal with fixed position and kept inside the screen, so a card's overflow or edge never
// cuts it. Opens on hover, focus or tap.
export function Hint({ text }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  const place = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const w = Math.min(280, window.innerWidth - 24);
    const left = Math.min(Math.max(12, r.left + r.width / 2 - w / 2), window.innerWidth - w - 12);
    const above = r.top > 140;
    setPos({ left, width: w, top: above ? undefined : r.bottom + 8, bottom: above ? window.innerHeight - r.top + 8 : undefined });
  };
  useEffect(() => {
    if (!pos) return;
    const close = (e) => { if (!ref.current?.contains(e.target)) setPos(null); };
    const hide = () => setPos(null);
    document.addEventListener("pointerdown", close);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => { document.removeEventListener("pointerdown", close); window.removeEventListener("scroll", hide, true); window.removeEventListener("resize", hide); };
  }, [pos]);
  return (
    <span ref={ref} className="pm-hint" tabIndex="0" role="note" aria-label={text} data-silent
      onPointerEnter={(e) => { if (e.pointerType === "mouse") place(); }} onPointerLeave={(e) => { if (e.pointerType === "mouse") setPos(null); }}
      onFocus={place} onBlur={() => setPos(null)} onClick={(e) => { e.stopPropagation(); pos ? setPos(null) : place(); }}>
      <HelpCircle size={12} />
      {pos && createPortal(<span className="pm-hint-pop" role="tooltip" style={pos}>{text}</span>, document.body)}
    </span>
  );
}
export function Tabs({ items, value, onChange, label }) {
  return (
    <div className="pm-tabs" role="tablist" aria-label={label || "View"}>
      {items.map(([id, text]) => (
        <button
          key={id}
          role="tab"
          aria-selected={value === id}
          className={`luna-btn ${value === id ? "luna-btn-active" : ""}`}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
// The app's dropdown: a trigger plus a menu styled like the chart menus (never the browser's native list).
// items: [id, text, icon?, note?]; icon is any node (a market logo, say), note a small grey tag ("Preview").
export function FilterSelect({ items, value, onChange, label }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef(null);
  const trigger = useRef(null);
  const list = useRef(null);
  const uid = useId();
  const current = items.find(([id]) => id === value) ?? items[0];
  useEffect(() => {
    if (!open) return;
    const dismiss = (event) => { if (!root.current?.contains(event.target)) setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    list.current?.focus();
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  const show = () => { setActive(Math.max(0, items.findIndex(([id]) => id === value))); setOpen(true); };
  const choose = (id) => { setOpen(false); trigger.current?.focus(); if (id !== value) onChange(id); };
  const onKey = (event) => {
    if (event.key === "Escape" || event.key === "Tab") { setOpen(false); if (event.key === "Escape") trigger.current?.focus(); return; }
    const moves = { ArrowDown: active + 1, ArrowUp: active - 1, Home: 0, End: items.length - 1 };
    if (event.key in moves) { event.preventDefault(); setActive((moves[event.key] + items.length) % items.length); }
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(items[active][0]); }
  };
  return (
    <div className={`pm-filter-select ${open ? "is-open" : ""}`} ref={root}>
      <button
        ref={trigger}
        type="button"
        className="pm-select-trigger"
        aria-label={`${label}: ${current?.[1] ?? ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(event) => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); show(); } }}
      >
        {current?.[2] && <span className="pm-select-icon">{current[2]}</span>}
        <span className="pm-select-value">{current?.[1]}</span>
      </button>
      <ChevronDown size={13} aria-hidden="true" />
      {open && (
        <ul
          ref={list}
          className="pm-chart-menu pm-select-menu"
          role="listbox"
          aria-label={label}
          tabIndex={-1}
          aria-activedescendant={`${uid}-${active}`}
          onKeyDown={onKey}
        >
          {items.map(([id, text, icon, note], index) => (
            <li
              key={id}
              id={`${uid}-${index}`}
              role="option"
              aria-selected={id === value}
              className={`${index === active ? "is-active" : ""} ${id === value ? "is-selected" : ""}`}
              onPointerEnter={() => setActive(index)}
              onClick={() => choose(id)}
            >
              {icon && <span className="pm-select-icon">{icon}</span>}
              <span>{text}</span>
              {note && <small>{note}</small>}
              {id === value && <Check size={13} aria-hidden="true" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
export function LinePlot({
  values,
  labels = [],
  height = 160,
  markers = [],
  ariaLabel = "Chart",
  unit = "USDG",
}) {
  const min = Math.min(...values),
    max = Math.max(...values),
    range = max - min || 1;
  const yAt = (value) =>
    max === min ? height / 2 : height - 25 - ((value - min) / range) * (height - 50);
  const points = values
    .map((v, i) => `${20 + (i / Math.max(1, values.length - 1)) * 660},${yAt(v)}`)
    .join(" ");
  return (
    <div className="pm-plot">
      <svg viewBox={`0 0 700 ${height}`} role="img" aria-label={ariaLabel}>
        {[0, 1, 2, 3].map((i) => (
          <line
            key={i}
            x1="20"
            x2="680"
            y1={25 + (i * (height - 50)) / 3}
            y2={25 + (i * (height - 50)) / 3}
            stroke="#443c5066"
            strokeDasharray="3 5"
          />
        ))}
        <polyline
          points={points}
          fill="none"
          stroke="#254a87"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
        {markers.map((m, i) => (
          <g key={i}>
            <circle
              cx={20 + (m.index / Math.max(1, values.length - 1)) * 660}
              cy={yAt(values[m.index])}
              r="4"
              fill={m.loss ? "#c85c67" : "#2d9562"}
            />
            <title>{m.label}</title>
          </g>
        ))}
      </svg>
      <div className="pm-plot-scale">
        <span>
          {money(max)} {unit}
        </span>
        <span>
          {money(min)} {unit}
        </span>
      </div>
      <div className="pm-plot-labels">
        {labels.map((x) => (
          <span key={x}>{x}</span>
        ))}
      </div>
    </div>
  );
}
/** Close a position: what comes back now, the PnL, and any profit that waits in the payout queue. */
function ClosePosition({ id, close }) {
  const { account } = useTradingSession();
  const { notify } = useProductUI();
  const position = account.positions.find((p) => String(p.id) === String(id));
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () => account.previewPosition(id).then((p) => live && setPreview(p)).catch((reason) => live && setError(reason.message));
    load();
    const timer = setInterval(load, 3000); // PnL moves with the price
    return () => { live = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  async function confirm() {
    setBusy(true); setError("");
    const result = await account.closePosition(id);
    setBusy(false);
    if (!result.ok) setError(result.error);
    else { notify(`Position #${id} closed.`); close(); }
  }
  const pnl = Number(preview?.pnl ?? position?.pnl ?? 0);
  const queued = Number(preview?.queued ?? 0);
  return (
    <div className="pm-deposit-source">
      {position && (
        <div className="pm-close-head">
          <strong>{position.symbol?.replace("-PERP", "")} {position.side} {money(position.leverage, 0)}×</strong>
          <small>${money(position.notional, 0)} position · entry {money(position.entry)}</small>
        </div>
      )}
      <dl className="pm-xc-quote">
        <div><dt>PnL</dt><dd className={pnl >= 0 ? "pm-up" : "pm-down"}>{preview ? `${pnl >= 0 ? "+" : "−"}${money(Math.abs(pnl))} USDG` : "…"}</dd></div>
        <div><dt>Back to your balance now</dt><dd>{preview ? `${money(Number(preview.returned))} USDG` : "…"}</dd></div>
        {queued > 0 && <div><dt>Profit in the payout queue</dt><dd>{money(queued)} USDG</dd></div>}
      </dl>
      <button className="pm-sheet-primary" onClick={confirm} disabled={busy || !position}>
        {busy ? "Closing…" : "Close position"}
      </button>
      <p className="pm-sheet-note">
        {error || (queued > 0
          ? "Profits are paid from the pool. If it runs short, your profit waits in the queue and is paid in order as funds come in."
          : "Closes at the market price, with your session key: no wallet prompt.")}
      </p>
    </div>
  );
}
/** Smallest deposit the Exchange accepts: minDeposit, plus the one-time activation fee on a wallet's first deposit. */
export function depositMinimum(account, limits) {
  const minDeposit = Number(limits?.minDeposit ?? 10);
  const fee = account.activated === false ? Number(limits?.activationFee ?? 1) : 0;
  return { minDeposit, fee, minimum: minDeposit + fee };
}
// Amount input for deposits and withdrawals: one box with the USDG chip and a Max shortcut, balance underneath.
function AmountField({ value, onChange, balance, balanceLabel }) {
  return (
    <div className="pm-amount">
      <div className="pm-amount-box">
        <span className="pm-amount-chip"><CollateralIcon size={16} /> USDG</span>
        <input autoFocus type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" aria-label="Amount in USDG" value={value} onChange={(e) => onChange(e.target.value)} />
      </div>
      <div className="pm-amount-meta">
        <span>{money(balance)} USDG {balanceLabel}</span>
        <button type="button" onClick={() => onChange(String(Math.floor(balance * 100) / 100))} disabled={!(balance > 0)}>Max</button>
      </div>
    </div>
  );
}
function Modal({ value, close }) {
  const ref = useRef(null);
  const { account, disconnectWallet, walletConnected, walletAddress, username: ownUsername, setUsername: setOwnUsername, protocolLimits } = useTradingSession();
  const { minimum: minDeposit, fee: activationFee } = depositMinimum(account, protocolLimits);
  const { notify, setModal } = useProductUI();
  const [wallets, setWallets] = useState([]);
  const [walletsScanned, setWalletsScanned] = useState(false);
  const [connecting, setConnecting] = useState(null);
  const [news, setNews] = useState(true); // mailing list opt-in, sent with an email sign-up
  const [depositOpen, setDepositOpen] = useState(false);
  const [amount, setAmount] = useState("10");
  const withdraw = value.type === "funds"; // "funds" is the withdraw sheet; deposits go through "deposit-trade"
  const [error, setError] = useState("");
  const [username, setUsername] = useState("");
  const [profile, setProfile] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (value.type !== "username" || !walletAddress) return;
    let live = true;
    fetchProfile(walletAddress)
      .then((next) => {
        if (!live) return;
        setProfile(next);
        setUsername((typed) => typed || next.username || ""); // never overwrite what the user already typed
        // The current name arrives after the field got focus: select it, so typing replaces it.
        requestAnimationFrame(() => {
          const input = document.querySelector(".tb-claim-input input");
          if (input && document.activeElement === input && input.selectionStart === input.selectionEnd) input.select();
        });
      })
      .catch((reason) => {
        if (!live) return;
        setProfile({ username: null });
        setError(`Your current username could not be loaded. ${reason.message}`);
      });
    return () => {
      live = false;
    };
  }, [value.type, walletAddress]);
  // Live check while typing: free, taken by another wallet, or already this wallet's.
  const [availability, setAvailability] = useState({ name: "", status: "idle" });
  useEffect(() => {
    if (value.type !== "username" || !walletAddress) return;
    const name = username;
    if (!USERNAME_PATTERN.test(name) || /^0x[0-9a-f]*$/.test(name) || name === profile?.username) return;
    let active = true;
    const timer = setTimeout(() => {
      fetchProfileByUsername(name)
        .then((owner) => active && setAvailability({ name, status: owner.wallet === walletAddress ? "mine" : "taken" }))
        .catch((reason) => active && setAvailability({ name, status: reason.code === "PROFILE_NOT_FOUND" || reason.status === 404 ? "free" : "idle" }));
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [value.type, username, walletAddress, profile?.username]);
  const nameIssue = username && (!USERNAME_PATTERN.test(username) || /^0x[0-9a-f]*$/.test(username))
    ? "3–24 lowercase letters, numbers, dots, hyphens or underscores, starting with a letter or number."
    : null;
  const nameStatus = !username || username === profile?.username ? null
    : nameIssue ? { tone: "bad", text: nameIssue }
    : availability.name !== username ? { tone: "wait", text: "Checking…" }
    : availability.status === "taken" ? { tone: "bad", text: `@${username} is taken. Try another one.` }
    : availability.status === "free" || availability.status === "mine" ? { tone: "good", text: `@${username} is available.` }
    : null;
  async function saveUsername() {
    setError("");
    if (!USERNAME_PATTERN.test(username) || /^0x[0-9a-f]*$/.test(username)) {
      setError("Use 3–24 lowercase letters, numbers, dots, hyphens or underscores, starting with a letter or number.");
      return;
    }
    if (username === profile?.username) {
      close();
      return;
    }
    setBusy(true);
    try {
      if (!account.wallet) throw new Error("No wallet available to sign. Reconnect your wallet.");
      const saved = await claimUsername(account.wallet, username);
      setProfile(saved);
      setOwnUsername(saved.username);
      value.onSaved?.(saved);
      notify(`Username saved: ${saved.username}`);
      close();
    } catch (reason) {
      setError(usernameError(reason));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    ref.current.showModal();
    // showModal focuses the first button (Close): start typing in the name field instead.
    ref.current.querySelector(".tb-claim-input input")?.focus();
  }, []);
  useEffect(() => {
    if (value.type !== "wallet") return;
    const stop = watchWallets(setWallets);
    // Extensions register a moment after the page loads: only then is an empty list really empty.
    const scanned = setTimeout(() => setWalletsScanned(true), 250);
    return () => { clearTimeout(scanned); stop(); };
  }, [value.type]);
  // Email sign-in is typed in this sheet (address → 6-digit code), not in Privy's window: Privy's window is not in the
  // browser's top layer, so it opened under this modal <dialog> and could not be used.
  const [emailStep, setEmailStep] = useState(null);
  const [emailAddress, setEmailAddress] = useState("");
  const [emailCode, setEmailCode] = useState("");
  useEffect(() => setEmailStep(null), [value.type]); // each time the sheet opens, start from the two options
  const signInError = (reason, fallback) => reason?.message || fallback;
  const signedInWith = async (getSession) => {
    await account.connect(await getSession());
    notify("Signed in. Your TradrBot wallet is ready.");
    tourAfterSignIn();
  };
  const sendCode = async (e) => {
    e?.preventDefault();
    setError("");
    const email = emailAddress.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setError("Type a valid email address.");
    setBusy(true);
    setConnecting("email");
    try {
      await sendEmailCode(email);
      setEmailCode("");
      setEmailStep("code");
    } catch (reason) {
      setError(signInError(reason, "Could not send the code. Try again."));
    } finally {
      setBusy(false);
      setConnecting(null);
    }
  };
  const verifyCode = async (e) => {
    e?.preventDefault();
    setError("");
    const code = emailCode.trim();
    if (!/^\d{6}$/.test(code)) return setError("Type the 6-digit code from the email.");
    setBusy(true);
    setConnecting("email");
    try {
      await signedInWith(() => loginWithEmailCode(code, { marketing: news }));
      close();
    } catch (reason) {
      setError(signInError(reason, "Could not sign in. Try again."));
    } finally {
      setBusy(false);
      setConnecting(null);
    }
  };
  // Google and X open Privy's own window: close this sheet first, or it would sit on top of it.
  const connectSocial = async (method, name) => {
    setError("");
    close();
    try {
      await signedInWith(() => loginWithSocial(method, { marketing: news }));
    } catch (reason) {
      if (reason?.code !== 4001) notify(signInError(reason, `Could not sign in with ${name}. Try again.`));
    }
  };
  const connectTo = async (wallet) => {
    setError("");
    setBusy(true);
    setConnecting(wallet.name);
    try {
      const connected = await connectWallet(wallet);
      await account.connect(connected);
      notify(`Wallet connected to ${NETWORK_NAME}.`);
      tourAfterSignIn();
      close();
      // Came through a call's link: one free signature records it (declined: asked again next time).
      if (pendingCall() && (await acceptCall(connected)) === "attributed") notify("Thanks! Your link is saved.");
    } catch (reason) {
      setError(reason?.code === 4001 || /reject/i.test(reason?.message ?? "") ? "Connection cancelled in your wallet." : reason?.message || "The wallet could not connect.");
    } finally {
      setBusy(false);
      setConnecting(null);
    }
  };
  async function transfer() {
    setError("");
    setBusy(true);
    const r = await account.transfer(Number(amount), withdraw);
    if (!r.ok) setError(r.error);
    else {
      notify(`${withdraw ? "Withdrawal" : "Deposit"} executed on ${NETWORK_NAME}.`);
      // One-click trading needs an activated account, so the first deposit is followed by the session signature.
      if (value.type === "deposit-trade" && !withdraw) {
        try {
          await account.enableSession();
          notify("Deposit complete. Trading is ready.");
          close();
        } catch (reason) {
          setError(`Your deposit completed, but trading authorization still needs a signature. ${reason.message}`);
        }
      } else close();
    }
    setBusy(false);
  }
  const title = {
    connect: "Connect",
    wallet: "Connect a wallet",
    "deposit-trade": "Deposit",
    settings: "Menu",
    support: "Support",
    funds: "Withdraw",
    close: "Close position",
    session: "One-click trading",
    username: "Pick your name",
    share: "Your TradrBot card",
  }[value.type];
  const share = value.data || {};
  // Built only from the real numbers the caller passes (or the connected account's realized PnL).
  const shareTitle = share.title || ownUsername || (walletAddress ? `${walletAddress.slice(0, 6)}…${walletAddress.slice(-4)}` : "TradrBot");
  const shareWallet = value.type === "share" ? share.address ?? walletAddress : null;
  const shareBot = useBotImage(shareWallet);
  // The wallet's TradrBot Points (season total) on the card and in the copied text.
  const sharePointsFeed = usePolledData(shareWallet ? `points:${shareWallet.toLowerCase()}` : null, () => fetchPoints(shareWallet), 60_000);
  const sharePoints = sharePointsFeed.data ? Number(sharePointsFeed.data.total) : null;
  // What the card shows is the user's pick among real numbers: the big one, up to 3 chips, the name and the look.
  const shareHeadlines = share.headlines ?? [{ id: "pnl", label: "PnL ($)", value: share.value || "$" + money(account.history.reduce((s, p) => s + p.pnl, 0)), tone: share.tone, detail: share.detail || "Net PnL · all time" }];
  const shareChipPool = [
    ...(sharePoints != null ? [{ id: "points", label: "Points", value: Math.round(sharePoints).toLocaleString("en-US"), gold: true }] : []),
    ...(share.chips ?? (share.stats ?? []).map(([label, v]) => ({ id: label, label, value: v }))),
  ];
  const [cardPick, setCardPick] = useState({});
  useEffect(() => setCardPick({}), [value]); // every card opens with its defaults
  const pick = { headline: shareHeadlines[0].id, name: true, look: "nft", chips: share.defaultChips ?? shareChipPool.slice(0, 3).map((c) => c.id), ...cardPick };
  const shareHead = shareHeadlines.find((h) => h.id === pick.headline) ?? shareHeadlines[0];
  const shareChips = pick.chips.map((id) => shareChipPool.find((c) => c.id === id)).filter(Boolean).slice(0, 3);
  const shareLook = pick.look === "nft" && !shareBot.image ? "logo" : pick.look;
  const shareName = share.nameable && !pick.name ? "" : shareTitle;
  const shareValue = shareHead.value;
  const shareDetail = shareHead.detail;
  const cardArgs = { title: shareName, value: shareValue, tone: shareHead.tone, detail: shareDetail, stats: shareChips.map((c) => [c.label, c.value, c.gold]), bot: shareBot.image, botId: shareBot.id, look: shareLook };
  const toggleChip = (id) => setCardPick((p) => {
    const now = p.chips ?? pick.chips;
    return { ...p, chips: now.includes(id) ? now.filter((x) => x !== id) : [...now.slice(-2), id] };
  });
  // The preview is the exact PNG the download saves.
  const [shareCard, setShareCard] = useState(null);
  const shareKey = value.type === "share" ? JSON.stringify(cardArgs) : null;
  useEffect(() => {
    if (!shareKey) return undefined;
    let live = true;
    let url;
    drawShareCard(cardArgs)
      .then(async (blob) => {
        if (!live || !blob) return;
        // In wallet browsers a blob: image can't be saved with a long-press; a data: image can.
        url = IN_APP_BROWSER ? await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); }) : URL.createObjectURL(blob);
        if (live) setShareCard({ key: shareKey, blob, url });
      })
      .catch(() => {});
    return () => { live = false; if (url?.startsWith("blob:")) URL.revokeObjectURL(url); };
    // shareKey covers every input of the card
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shareKey]);
  const shareText = [shareName ? `TradrBot · ${shareName}` : "TradrBot", `${shareValue} ${shareDetail.toLowerCase()}`, ...shareChips.map((c) => `${c.id === "points" ? "TradrBot Points" : c.label}: ${c.value}`), "Make DeFi great again."].join("\n");
  async function copy() {
    try {
      await navigator.clipboard.writeText(shareText);
      notify("Copied your card text.");
    } catch {
      setError("Clipboard unavailable. Select and copy the card text.");
    }
  }
  async function download() {
    const blob = shareCard?.key === shareKey ? shareCard.blob : await drawShareCard(cardArgs);
    if (!blob) return setError("Could not draw your card. Try again.");
    // Phones: the native share sheet ("Save image", X, Telegram…). Wallet in-app browsers (OKX, MetaMask, Trust)
    // ignore <a download>, so there the preview is a data: image the user can long-press to save.
    const file = new File([blob], "tradrbot-card.png", { type: "image/png" });
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], text: shareText });
        return;
      } catch (e) {
        if (e?.name === "AbortError") return;
      }
    }
    if (IN_APP_BROWSER) {
      notify("Long-press the image to save it.");
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "tradrbot-card.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <dialog
      ref={ref}
      className={`pm-modal pm-modal-${value.type}${value.type === "connect" ? " pm-modal-wallet" : ""}${["connect", "wallet", "deposit-trade", "funds", "close"].includes(value.type) ? " pm-sheet" : ""}`}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="pm-modal-heading">
        <h2>{title}</h2>
        <button aria-label="Close dialog" onClick={close}>
          <X size={18} />
        </button>
      </div>
      <div className="pm-modal-body">
        {value.type === "support" && (
          <>
            <p>Find answers about trading, balances and your session.</p>
            <div className="pm-settings-options">
              <Link className="luna-btn" to="/docs" hash="faq" onClick={close}>
                FAQ <ArrowUpRight size={12} />
              </Link>
              <Link className="luna-btn" to="/docs" onClick={close}>
                Documentation <ArrowUpRight size={12} />
              </Link>
              <button className="luna-btn" onClick={() => setModal({ type: "session" })}>
                Session & limits <ArrowUpRight size={12} />
              </button>
            </div>
          </>
        )}
        {value.type === "settings" && (
          <div className="tb-set">
            {walletConnected ? (
              <div className="tb-set-account">
                <span className="tb-set-avatar" aria-hidden="true"><Wallet size={16} /></span>
                <span className="tb-set-who">
                  <strong>{ownUsername || `${walletAddress?.slice(0, 6)}…${walletAddress?.slice(-4)}`}</strong>
                  <small><i className="tb-set-dot" />{NETWORK_NAME}</small>
                </span>
                <button
                  type="button"
                  className="tb-set-icon"
                  aria-label="Copy address"
                  onClick={() => { navigator.clipboard?.writeText(walletAddress ?? "").then(() => notify("Address copied.")).catch(() => {}); }}
                >
                  <Copy size={15} />
                </button>
              </div>
            ) : (
              <button type="button" className="tb-set-connect" onClick={() => setModal({ type: "wallet" })}>
                <Wallet size={16} /> Connect wallet
              </button>
            )}

            {/* Money first: the two things people come here for. */}
            {walletConnected && (
              <div className="tb-set-money">
                <button type="button" className="is-primary" onClick={() => setModal({ type: "deposit-trade" })}>Deposit</button>
                <button type="button" onClick={() => setModal({ type: "funds", withdraw: true })}>Withdraw</button>
              </div>
            )}

            <div className="tb-set-group">
              <div className="tb-set-row">
                <Moon size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>Dark mode</strong></span>
                <ThemeToggle />
              </div>
              <div className="tb-set-row">
                <Volume2 size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>Sounds</strong></span>
                <SoundToggle />
              </div>
              {walletConnected && (
                <button type="button" className="tb-set-row" onClick={() => setModal({ type: "session" })}>
                  <KeyRound size={16} className="tb-set-row-icon" />
                  <span className="tb-set-row-text"><strong>One-click trading</strong><small>Trade without signing each time</small></span>
                  <ChevronRight size={16} className="tb-set-row-go" />
                </button>
              )}
            </div>

            <p className="tb-set-label">Help</p>
            <div className="tb-set-group">
              <Link className="tb-set-row" to="/trade" onClick={() => { restartTour(); close(); }}>
                <Sparkles size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>Take the tour</strong><small>Ends in your first deposit, +2,500 pts</small></span>
                <ChevronRight size={16} className="tb-set-row-go" />
              </Link>
              <Link className="tb-set-row" to="/docs" onClick={close}>
                <BookOpen size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>How it works</strong><small>Docs and FAQ</small></span>
                <ChevronRight size={16} className="tb-set-row-go" />
              </Link>
              <Link className="tb-set-row" to="/por" onClick={close}>
                <ShieldCheck size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>Proof of reserves</strong><small>The pool, live from the contracts</small></span>
                <ChevronRight size={16} className="tb-set-row-go" />
              </Link>
              <Link className="tb-set-row" to="/terms" onClick={close}>
                <ScrollText size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>Terms of Use</strong><small>Rules, risks and privacy</small></span>
                <ChevronRight size={16} className="tb-set-row-go" />
              </Link>
            </div>

            {walletConnected && (
              <button
                type="button"
                className="tb-set-disconnect"
                onClick={() => { disconnectWallet(); notify("Wallet disconnected from this interface."); close(); }}
              >
                <LogOut size={15} /> Disconnect wallet
              </button>
            )}
          </div>
        )}
        {value.type === "connect" && (
          <div className="pm-wallet-list tb-connect">
            <div className="tb-connect-hero">
              <div className="tb-connect-bot" aria-hidden="true"><img src="/brand/tradrbot-128.png" alt="" width="72" height="72" /></div>
              <h3>Hey, I&apos;m TradrBot</h3>
              <p>Sign in to go long or short on BTC, ETH and SOL, up to 1000×.</p>
            </div>
            {!emailStep ? (
              <button type="button" className="tb-connect-primary" onClick={() => { setError(""); setEmailStep("email"); }} disabled={busy}>
                <span className="pm-wallet-fallback"><Mail size={16}/></span>
                <strong>Email, Google or X</strong>
                <ChevronRight size={16} className="pm-wallet-go" />
              </button>
            ) : (
              <div className="tb-connect-email">
                {emailStep === "email" ? (
                  <form onSubmit={sendCode}>
                    <input type="email" autoComplete="email" inputMode="email" placeholder="you@email.com" autoFocus
                      value={emailAddress} onChange={(e) => setEmailAddress(e.target.value)} aria-label="Email address" disabled={busy} />
                    <button type="submit" className="tb-connect-go" disabled={busy || !emailAddress.trim()}>
                      {connecting === "email" ? <Loader2 size={15} className="pm-wallet-spin" /> : "Continue"}
                    </button>
                  </form>
                ) : (
                  <form onSubmit={verifyCode}>
                    <p className="tb-connect-sent">We sent a 6-digit code to <strong>{emailAddress.trim()}</strong>.</p>
                    <input type="text" autoComplete="one-time-code" inputMode="numeric" maxLength={6} placeholder="123456" autoFocus
                      value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, ""))} aria-label="Code from the email" disabled={busy} className="tb-connect-code" />
                    <button type="submit" className="tb-connect-go" disabled={busy || emailCode.length !== 6}>
                      {connecting === "email" ? <Loader2 size={15} className="pm-wallet-spin" /> : "Sign in"}
                    </button>
                    <button type="button" className="tb-connect-link" onClick={() => { setError(""); setEmailStep("email"); }} disabled={busy}>Use another email</button>
                  </form>
                )}
                {emailStep === "email" && <>
                  <div className="tb-connect-or"><span>or</span></div>
                  <button type="button" className="tb-connect-google" onClick={() => connectSocial("google", "Google")} disabled={busy}>
                    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3 0 5.8 1.1 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3 0 5.8 1.1 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>
                    Continue with Google
                  </button>
                  <button type="button" className="tb-connect-google" onClick={() => connectSocial("twitter", "X")} disabled={busy}>
                    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M18.9 1.2h3.7l-8 9.2L24 22.8h-7.4l-5.8-7.6-6.6 7.6H.5l8.6-9.8L0 1.2h7.6l5.2 6.9 6.1-6.9zm-1.3 19.4h2L6.5 3.2H4.3l13.3 17.4z"/></svg>
                    Continue with X
                  </button>
                </>}
                {error && <p className="tb-connect-error" role="alert">{error}</p>}
              </div>
            )}
            <button type="button" onClick={() => setModal({ type: "wallet", direct: true })} disabled={busy}>
              <span className="pm-wallet-fallback"><Wallet size={16}/></span>
              <strong>Wallet</strong>
              <ChevronRight size={16} className="pm-wallet-go" />
            </button>
            <label className="pm-wallet-note pm-wallet-news">
              <input type="checkbox" checked={news} onChange={(e) => setNews(e.target.checked)} />
              Email me TradrBot news. Unsubscribe anytime.
            </label>
            <p className="pm-wallet-note">With email you get your own wallet, created for you: no app to install, no SOL needed. Only you can move its funds.</p>
            <p className="pm-wallet-note pm-wallet-terms">By continuing you agree to the <Link to="/terms" onClick={close}>Terms of Use</Link> and confirm you are not in the US, Canada, the UK or a sanctioned region.</p>
          </div>
        )}
        {value.type === "wallet" && (
          <div className="pm-wallet-list">
            {wallets.length ? <>
              {wallets.map((wallet) => {
                const { name } = wallet;
                return (
                  <button key={name} type="button" onClick={() => connectTo(wallet)} disabled={busy} aria-busy={connecting === name}>
                    {wallet.icon ? <img src={wallet.icon} alt="" /> : <span className="pm-wallet-fallback"><Wallet size={16}/></span>}
                    <strong>{name}</strong>
                    {connecting === name
                      ? <small><Loader2 size={13} className="pm-wallet-spin" /> Confirm in wallet</small>
                      : <ChevronRight size={16} className="pm-wallet-go" />}
                  </button>
                );
              })}
              <p className="pm-wallet-note">TradrBot never sees your keys. Trades are signed in your wallet, on {NETWORK_NAME}.</p>
              <p className="pm-wallet-note pm-wallet-terms">By connecting a wallet you agree to the <Link to="/terms" onClick={close}>Terms of Use</Link> and confirm you are not in the US, Canada, the UK or a sanctioned region.</p>
            </> : walletsScanned ? (IS_MOBILE ? <>
              <p className="pm-wallet-note pm-wallet-note-top">This browser has no wallet. Open TradrBot inside your wallet app:</p>
              {walletAppLinks().map(({ name, href }) => (
                <a key={name} className="pm-wallet-app" href={href}>
                  <span className="pm-wallet-fallback"><Wallet size={16}/></span>
                  <strong>Open in {name}</strong>
                  <ChevronRight size={16} className="pm-wallet-go" />
                </a>
              ))}
              <p className="pm-wallet-note">No wallet yet? Install Phantom or Solflare from your app store, then come back with the button above.</p>
              <p className="pm-wallet-note pm-wallet-terms">By connecting a wallet you agree to the <Link to="/terms" onClick={close}>Terms of Use</Link> and confirm you are not in the US, Canada, the UK or a sanctioned region.</p>
            </> : <div className="pm-wallet-empty"><Wallet size={25}/><strong>No browser wallet found</strong><small>Install a Solana wallet such as Phantom, Solflare or Backpack, then reload this page.</small></div>) : null}
          </div>
        )}
        {value.type === "deposit-trade" && (
          <div className="pm-deposit-source">
            {!depositOpen ? <>
              {TESTNET && (
                <button
                  type="button"
                  className="pm-deposit-chain"
                  disabled={busy || !walletConnected || !walletAddress}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const { amount: got } = await claimTestUsdg(walletAddress);
                      notify(`${money(Number(got), 0)} test USDG on the way to your wallet`);
                    } catch (e) {
                      notify(e.code === "RateLimited" ? "You already claimed test USDG today" : "The faucet failed. Try again in a minute.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <img className="pm-chain-logo" src="/logos/solana.svg" alt="" />
                  <span><strong>Get test USDG</strong><small>{NETWORK_NAME} only · free test USDG, once a day</small></span>
                  <span />
                  <ChevronRight size={16} className="pm-deposit-go"/>
                </button>
              )}
              <button type="button" className="pm-deposit-chain" onClick={() => { setAmount(String(minDeposit)); setDepositOpen(true); }}>
                <img className="pm-chain-logo" src="/logos/solana.svg" alt="" />
                <span><strong>From your wallet</strong><small>{money(account.walletBalance)} USDG on {NETWORK_NAME}</small></span>
                <span />
                <ChevronRight size={16} className="pm-deposit-go"/>
              </button>
              {CLUSTER === "mainnet-beta" && (
                <a className="pm-deposit-chain" href={`https://jup.ag/swap/SOL-${TRUSTED.collateralMint}`} target="_blank" rel="noreferrer">
                  <CollateralIcon size={28} />
                  <span><strong>Get USDG</strong><small>Swap any Solana token for USDG on Jupiter</small></span>
                  <span />
                  <ArrowUpRight size={16} className="pm-deposit-go"/>
                </a>
              )}
            </> : <>
              <button type="button" className="pm-deposit-back" onClick={() => setDepositOpen(false)}><ChevronLeft size={14} /> Deposit options</button>
              <AmountField value={amount} onChange={setAmount} balance={account.walletBalance} balanceLabel={`in your wallet on ${NETWORK_NAME}`} />
              {activationFee > 0 && Number(amount) >= minDeposit && (
                <p className="pm-sheet-note pm-deposit-split">
                  Deposit {money(Number(amount))} → {money(Number(amount) - activationFee)} to trade + {money(activationFee, 0)} one-time activation
                </p>
              )}
              <button className="pm-sheet-primary" onClick={transfer} disabled={busy || !(Number(amount) >= minDeposit) || Number(amount) > account.walletBalance}>
                {busy ? "Confirm in your wallet…" : Number(amount) > account.walletBalance ? "Not enough USDG in your wallet" : Number(amount) < minDeposit ? `Minimum deposit is ${money(minDeposit, 0)} USDG` : `Deposit ${money(Number(amount))} USDG`}
              </button>
              <p className="pm-sheet-note">
                {activationFee > 0
                  ? `First deposit: minimum ${money(minDeposit, 0)} USDG, including the one-time ${money(activationFee, 0)} USDG activation. Then one more signature turns on one-click trading. No SOL needed.`
                  : "One signature, no SOL needed: TradrBot pays the network fee."}
              </p>
            </>}
          </div>
        )}
        {value.type === "close" && <ClosePosition id={value.id} close={close} />}
        {value.type === "funds" && (
          <div className="pm-deposit-source">
            <AmountField value={amount} onChange={setAmount} balance={account.availableMargin} balanceLabel="available to withdraw" />
            <button className="pm-sheet-primary" onClick={transfer} disabled={busy || !(Number(amount) > 0) || Number(amount) > account.availableMargin}>
              {busy ? "Confirm in your wallet…" : Number(amount) > account.availableMargin ? "More than you have available" : `Withdraw ${money(Number(amount) || 0)} USDG`}
            </button>
            <p className="pm-sheet-note">Arrives as USDG in your wallet on {NETWORK_NAME}. Open positions keep their margin.</p>
          </div>
        )}
        {value.type === "session" && (
          <div className="tb-set">
            <div className="tb-set-group">
              <div className="tb-set-row">
                <KeyRound size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text">
                  <strong>{account.sessionUntil > Date.now() ? "On" : "Off"}</strong>
                  <small>{account.sessionUntil > Date.now() ? `Until ${new Date(account.sessionUntil).toLocaleDateString("en-US", { month: "short", day: "numeric" })}, in this browser` : "You sign every trade in your wallet"}</small>
                </span>
                <i className={`tb-set-state${account.sessionUntil > Date.now() ? " is-on" : ""}`} aria-hidden="true" />
              </div>
            </div>
            <p className="tb-set-note">Trade without signing in your wallet each time. The key lives only in this browser and can never withdraw your money.</p>
            <div className="tb-set-money">
              <button type="button" className="is-primary" onClick={async()=>{setError("");setBusy(true);try{await account.enableSession();notify("One-click trading is on for this browser.");}catch(reason){setError(reason.message);}finally{setBusy(false);}}} disabled={busy}>
                {account.sessionUntil > Date.now() ? "Renew" : "Turn on"}
              </button>
              <button
                type="button"
                disabled={busy || !(account.sessionUntil > Date.now())}
                onClick={async () => {
                  const result = await account.revokeSession();
                  if (!result.ok) setError(result.error);
                  else { notify("One-click trading is off."); close(); }
                }}
              >
                Turn off
              </button>
            </div>
            <div className="tb-set-group">
              <button
                type="button"
                className="tb-set-row"
                onClick={() => {
                  account.update((st) => ({ ...st, pauseUntil: Date.now() + 86400000 }));
                  notify("Trading paused for 24 hours in this browser. Open positions stay open.");
                  close();
                }}
              >
                <Moon size={16} className="tb-set-row-icon" />
                <span className="tb-set-row-text"><strong>Take a 24h break</strong><small>No new trades from this browser. Open positions stay open.</small></span>
                <ChevronRight size={16} className="tb-set-row-go" />
              </button>
            </div>
          </div>
        )}
        {value.type === "username" && (
          walletConnected && walletAddress ? (
            <form className="tb-claim" onSubmit={(e) => { e.preventDefault(); saveUsername(); }}>
              <div className="tb-claim-head">
                <BotAvatar address={walletAddress} className="tb-claim-bot" alt="" />
                <p>
                  {profile?.username
                    ? <>You&apos;re <strong>@{profile.username}</strong>. Pick a new name below.</>
                    : <>Your name on the leaderboard, your profile and your invite link.</>}
                </p>
              </div>
              <label className={`tb-claim-input ${error || nameStatus?.tone === "bad" ? "is-bad" : nameStatus?.tone === "good" ? "is-good" : ""}`}>
                <span aria-hidden="true">@</span>
                <input
                  value={username}
                  maxLength="24"
                  placeholder="your.name"
                  onFocus={(e) => e.target.select()}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck="false"
                  aria-label="Username"
                  aria-invalid={nameStatus?.tone === "bad" || !!error}
                  aria-describedby="pm-username-status"
                  disabled={busy}
                  onChange={(e) => {
                    setUsername(e.target.value.toLowerCase().replace(/\s+/g, ""));
                    setError("");
                  }}
                />
              </label>
              <p id="pm-username-status" className={`tb-claim-status ${error ? "is-bad" : nameStatus ? `is-${nameStatus.tone}` : ""}`} role="status">
                {error || nameStatus?.text || <>tradrbot.com/u/<strong>{username || "your.name"}</strong></>}
              </p>
              <button
                type="submit"
                className="luna-btn luna-btn-active pm-wide"
                disabled={busy || !profile || !username || nameStatus?.tone === "bad" || nameStatus?.tone === "wait"}
              >
                {busy ? "Sign in your wallet…" : !profile ? "Loading…" : profile.username ? "Change name" : "Claim name"}
              </button>
              <small className="tb-claim-note">Free: one signature, no gas. You can change it once a day.</small>
            </form>
          ) : (
            <>
              <p>Connect your wallet to claim a username. It is linked to your wallet and shown on the leaderboard.</p>
              <button className="luna-btn luna-btn-active pm-wide" onClick={() => setModal({ type: "wallet" })}>
                Connect wallet
              </button>
            </>
          )
        )}
        {value.type === "share" && (
          <>
            <div className="tb-share-png">
              {shareCard?.key === shareKey
                ? <img src={shareCard.url} alt={`TradrBot card: ${shareTitle}, ${shareValue}`} />
                : <span><Loader2 size={18} className="pm-wallet-spin" /> Drawing your card…</span>}
            </div>
            {IN_APP_BROWSER && shareCard?.key === shareKey && <p className="pm-sheet-note">Long-press the image to save it.</p>}
            <div className="tb-share-opts">
              {shareHeadlines.length > 1 && <div><span>Show</span><div className="tb-share-seg">
                {shareHeadlines.map((h) => <button key={h.id} type="button" aria-pressed={shareHead.id === h.id} onClick={() => setCardPick((p) => ({ ...p, headline: h.id }))}>{h.label}</button>)}
              </div></div>}
              {shareChipPool.length > 0 && <div><span>Stats <small>up to 3</small></span><div className="tb-share-seg">
                {shareChipPool.map((c) => <button key={c.id} type="button" aria-pressed={shareChips.some((x) => x.id === c.id)} onClick={() => toggleChip(c.id)}>{c.label}</button>)}
              </div></div>}
              <div><span>Look</span><div className="tb-share-seg">
                {[["nft", "My NFT"], ["logo", "TradrBot"], ["plain", "Text only"]].filter(([id]) => id !== "nft" || shareBot.image).map(([id, l]) => <button key={id} type="button" aria-pressed={shareLook === id} onClick={() => setCardPick((p) => ({ ...p, look: id }))}>{l}</button>)}
              </div></div>
              {share.nameable && <div><span>Name</span><div className="tb-share-seg">
                <button type="button" aria-pressed={pick.name} onClick={() => setCardPick((p) => ({ ...p, name: true }))}>Show</button>
                <button type="button" aria-pressed={!pick.name} onClick={() => setCardPick((p) => ({ ...p, name: false }))}>Hide</button>
              </div></div>}
            </div>
            <div className="pm-modal-actions">
              <button className="luna-btn" onClick={copy}>
                <Copy size={13} /> Copy text
              </button>
              <button className="luna-btn luna-btn-active" onClick={download}>
                <Download size={13} /> Download image
              </button>
            </div>
          </>
        )}
        {error && value.type !== "username" && !(value.type === "connect" && emailStep) && (
          <p role="alert" className="pm-error">
            {error}
          </p>
        )}
      </div>
    </dialog>
  );
}
