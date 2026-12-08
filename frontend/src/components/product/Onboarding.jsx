import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { X } from "lucide-react";

import { useTradingSession } from "@/hooks/useTradingSession";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchPoints } from "@/lib/tradrbotApi";
import { REFERRAL_RULES } from "@/lib/referrals";
import { useProductUI } from "./ProductUI";
import { useFeatures } from "@/hooks/useFeatures";

// The guided tour: TradrBot walks through every page of the app in very simple English, then comes back to Trade for
// the deposit. Progress lives in this browser; the 2,500 points are given by the backend for the
// account's first deposit (the server can check the deposit, not the tour).
// Progress is kept per wallet (a new wallet gets its own tour), and under "anon" before one connects.
const KEY = "tb.onboarding.v1";
const RESTART = `${KEY}:restart`;
const SKIPPED = `${KEY}:skipped-now`; // this tab: skipped, so don't open again just because a wallet connected
let owner = "anon";
const keyOf = (who = owner) => `${KEY}:${who}`;
export const TOUR_POINTS = 2_500;
const PTS = TOUR_POINTS.toLocaleString("en-US");

const get = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const set = (k, v) => {
  try {
    if (v == null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* The tour just shows again next time. */
  }
};
const read = () => get(keyOf());
/** Has this browser shown the tour before, to anyone (a wallet, or a visitor before connecting)? */
const seenHere = () => {
  try {
    return Object.keys(localStorage).some((k) => k.startsWith(`${KEY}:`) && k !== RESTART);
  } catch {
    return false;
  }
};
const write = (v) => set(keyOf(), v);

/** Starts the tour again from anywhere (the menu, the points page). */
/**
 * Someone just signed in (email or wallet): a tour skipped earlier in this tab, while still a visitor, must not stop
 * the new account's own tour. It still opens only if this wallet never saw it and has not deposited yet.
 */
export function tourAfterSignIn() {
  try {
    sessionStorage.removeItem(SKIPPED);
  } catch {
    /* optional */
  }
  dispatchEvent(new Event("tb:tour"));
}

export function restartTour() {
  set(RESTART, "1");
  dispatchEvent(new Event("tb:tour"));
}

// Each step: the page it lives on, what to light up, and one simple line. `wait` steps move on when the user acts.
const STEPS = [
  { id: "hello", route: "/trade", text: `Hi, I'm TradrBot! Want a quick tour? Stay until your first deposit and you earn ${PTS} points.` },
  { id: "ticket", route: "/trade", target: ".hm-focus-order-entry", text: "This is where you trade. Price going up? Long. Going down? Short. Then pick how much." },
  { id: "profile", route: "/profile", target: ".tb-kpis", text: "Your profile: your balance, your profit and every trade you made." },
  { id: "points", route: "/points", target: ".tb-points-hero", text: "Your points. Every $100 you trade earns 10. Points are points. Stack them while it's early 👀" },
  { id: "ranking", route: "/leaderboard", target: ".tb-lb-list", text: "Everyone is ranked by points or profit. Can you make the top 10?", nftText: "Everyone is ranked by points or profit. Your TradrBot NFT shows up here too." },
  { id: "invite", feature: "referrals", route: "/points", target: ".tb-invite-btn", text: `Bring friends: Invite gives you a link. You get ${REFERRAL_RULES.bonus.toLocaleString("en-US")} points when one trades $10k, plus ${REFERRAL_RULES.sharePct}% of every point they earn all season.` },
  { id: "agents", feature: "agents", route: "/agents", target: ".tb-agents-hero", text: "Want an AI to trade for you? We run Claude, GPT and more: 2 free trades, then from $2 for 5. Or plug in your own AI with our MCP." },
  { id: "fund", route: "/trade", target: ".pd-header-deposit, .pd-header-connect", text: "Last step: add 11 USDG and you're ready to trade.", offText: "Last step: connect your wallet and add 11 USDG. That's it!", fundedText: "Last step: this is Deposit. You already have money in, so you're ready. Add more here anytime.", wait: true },
  { id: "done", route: "/trade", text: `You're in! +${PTS} points are yours. Now pick Long or Short and make your first trade.`, againText: "You're all set! Pick Long or Short and make your next trade." },
  { id: "skipped", text: `No problem, explore on your own! You can start the tour anytime from the ☰ menu. It still pays ${PTS} points.` },
];
const at = (id) => STEPS.findIndex((s) => s.id === id);
const COUNTED = at("done"); // steps 1…COUNTED-1 show "n/total"

/** Types the line out like the bot is talking. A click shows it all at once. */
function useTyping(text) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setN(text.length);
      return;
    }
    setN(0);
    const id = setInterval(() => setN((v) => (v >= text.length ? (clearInterval(id), v) : v + 1)), 16);
    return () => clearInterval(id);
  }, [text]);
  return [text.slice(0, n), n >= text.length, () => setN(text.length)];
}

// Anything on top of the page (a sheet, the wallet picker, an invite card) pauses the tour until it closes.
const BLOCKING = "dialog[open], .tb-invite-backdrop, .tb-invite-accept";

export default function Onboarding() {
  const { walletConnected, walletAddress, account } = useTradingSession();
  const wallet = walletConnected && walletAddress ? walletAddress : null;
  owner = wallet ?? "anon";
  // Has this wallet already made its first deposit (the backend's onboarding flag)? Then there is nothing to show it.
  const { data: points } = usePolledData(wallet ? `points:${wallet}` : null, () => fetchPoints(wallet), 30_000);
  const serverDone = wallet ? points?.onboarding?.done ?? null : false;
  const { setModal } = useProductUI();
  const features = useFeatures();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [step, setStep] = useState(null); // null = not showing
  const [rect, setRect] = useState(null);
  const deposits = (account.history ?? []).filter((h) => h.reason === "deposit").length;
  const funded = walletConnected && account.availableMargin > 0;
  const fundStart = useRef(0);
  const hadBonus = useRef(false);
  const [hidden, setHidden] = useState(false);
  const current = step == null ? null : STEPS[step];
  const onLanding = pathname === "/";

  // Opens by itself for a wallet that hasn't deposited yet (on any app page, as soon as it connects), for a
  // visitor without a wallet on their first visit to Trade, and after "Take the tour". A tour left halfway picks up
  // where it was. Already showing: it just keeps going with the wallet that connected.
  const showing = step != null;
  useEffect(() => {
    if (onLanding || showing) return;
    const open = () => {
      if (document.querySelector(BLOCKING)) return false;
      if (get(RESTART)) {
        set(RESTART, null);
        try {
          sessionStorage.removeItem(SKIPPED);
        } catch {
          /* optional */
        }
        setStep(0);
        write("0");
        return true;
      }
      // It opens by itself once per wallet, never again after a reload or a reconnect: seen is seen, whatever step
      // it was left on ("Take the tour" in the menu starts it again). The bonus comes with the first deposit anyway.
      if (read() != null) return true;
      if (wallet && serverDone == null) return false; // still asking the backend
      if (wallet && serverDone) {
        write("done");
        return true;
      }
      // No wallet (a visitor, or a wallet still reconnecting after a reload): only on a first visit to Trade
      // in a browser that never showed the tour.
      if (!wallet && (location.pathname !== "/trade" || seenHere())) return true;
      if (sessionStorage.getItem(SKIPPED)) return true; // skipped a minute ago, before connecting
      setStep(0);
      write("0");
      return true;
    };
    let timer;
    const tryOpen = (delay) => {
      clearTimeout(timer);
      timer = setTimeout(function tick() {
        if (!open()) timer = setTimeout(tick, 600);
      }, delay);
    };
    tryOpen(1200);
    const again = () => tryOpen(300);
    addEventListener("tb:tour", again);
    return () => {
      clearTimeout(timer);
      removeEventListener("tb:tour", again);
    };
  }, [onLanding, showing, wallet, serverDone, pathname]);

  const go = useCallback((i) => {
    let next = i;
    while (STEPS[next]?.feature && !features[STEPS[next].feature]) next++; // not open yet: skip it
    // Skip what is already done: connected, money in the account.
    const s = STEPS[next];
    if (s?.id === "fund") {
      fundStart.current = deposits;
      hadBonus.current = !!serverDone; // already earned before this tour: the ending doesn't promise it again
    }
    setRect(null);
    setStep(next);
    write(s.id === "done" || s.id === "skipped" ? s.id : String(next));
    if (s.route && location.pathname !== s.route) navigate({ to: s.route });
  }, [navigate, features, deposits, serverDone]);

  useEffect(() => {
    if (step != null && wallet) write(STEPS[step].id === "done" || STEPS[step].id === "skipped" ? STEPS[step].id : String(step));
  }, [wallet, step]);

  // Stay on the step's page (after a reload, or a link the user clicked mid-tour).
  useEffect(() => {
    if (current?.route && !onLanding && pathname !== current.route) navigate({ to: current.route });
  }, [current, pathname, onLanding, navigate]);

  // Waiting steps move on by themselves when the user does the thing.
  useEffect(() => {
    if (!current?.wait) return;
    const id = current.id;
    // One step for both: connect if needed, then deposit; it ends when the money lands.
    if (id === "fund" && walletConnected && deposits > fundStart.current) go(at("done")); // a deposit landed
  }, [current, step, go, walletConnected, deposits]);

  // Light up the step's element as soon as its page shows it, and follow it as the page scrolls or resizes.
  useEffect(() => {
    if (!current) return;
    let frame;
    let el = null;
    let scrolled = false;
    const started = Date.now();
    const follow = () => {
      setHidden(!!document.querySelector(BLOCKING));
      if (current.target && (!el || !el.isConnected)) el = document.querySelector(current.target);
      if (el && !scrolled) {
        const b = el.getBoundingClientRect();
        if (b.top < 60 || b.bottom > innerHeight - 40) el.scrollIntoView({ block: "center", behavior: "smooth" });
        scrolled = true;
      }
      if (el) {
        const b = el.getBoundingClientRect();
        const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0; // the ring follows the element's own corners
        setRect((r) => (r && r.top === b.top && r.left === b.left && r.width === b.width && r.height === b.height && r.radius === radius ? r : { top: b.top, left: b.left, width: b.width, height: b.height, radius }));
      } else if (!current.target || Date.now() - started > 2500) {
        setRect(null); // nothing to point at (or this page doesn't have it right now): talk from the middle
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [current]);

  const [shown, typed, finish] = useTyping((!walletConnected && current?.offText) || (funded && current?.fundedText) || (current?.id === "done" && hadBonus.current && current?.againText) || (features.nft && current?.nftText) || (features.agents && current?.liveText) || current?.text || "");
  const skip = useCallback(() => {
    setRect(null);
    setStep(at("skipped"));
    write("skipped");
    try {
      sessionStorage.setItem(SKIPPED, "1");
    } catch {
      /* optional */
    }
  }, []);
  const close = useCallback(() => setStep(null), []);
  useEffect(() => {
    if (!current) return;
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      if (current.id === "done" || current.id === "skipped") close();
      else skip();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [current, skip, close]);

  if (!current || hidden || onLanding) return null;
  if (current.route && pathname !== current.route) return null; // on its way to the step's page

  // The bubble goes under the lit part, or above it, or inside its bottom edge when it fills the screen.
  const pad = 4; // hug the element: a wide gap made the ring look like it floats
  const width = Math.min(370, innerWidth - 32);
  let style = { width };
  if (rect) {
    const below = rect.top + rect.height + pad + 14;
    const left = Math.max(16, Math.min(rect.left, innerWidth - width - 16));
    if (below + 210 < innerHeight) style = { ...style, top: below, left };
    else if (rect.top - 210 > 0) style = { ...style, bottom: innerHeight - rect.top + pad + 14, left };
    else style = { ...style, bottom: Math.max(16, innerHeight - rect.top - rect.height + 16), left };
  }

  const next = () => (typed ? go(step + 1) : finish());
  const action = {
    hello: <><button type="button" className="is-primary" onClick={() => go(1)}>Show me · +{PTS} pts</button><button type="button" onClick={skip}>I&apos;ll explore alone</button></>,
    fund: walletConnected
      ? <><button type="button" className="is-primary" onClick={() => setModal({ type: "deposit-trade" })}>Deposit</button>{funded && <button type="button" onClick={() => go(at("done"))}>I&apos;m done</button>}</>
      : <button type="button" className="is-primary" onClick={() => setModal({ type: "wallet" })}>Connect wallet</button>,
    done: <button type="button" className="is-primary" onClick={close}>Got it</button>,
    skipped: <button type="button" className="is-primary" onClick={close}>Got it</button>,
  }[current.id] ?? <button type="button" className="is-primary" onClick={next}>Next</button>;
  const counted = step > 0 && step < COUNTED;
  // Count only the steps this launch shows (a feature that's off has no step).
  const shownSteps = STEPS.slice(1, COUNTED).filter((x) => !x.feature || features[x.feature]);

  return createPortal(
    <div className={`tb-tour${rect ? "" : " is-center"}${current.id === "done" ? " is-done" : ""}`} role="dialog" aria-modal="false" aria-label="Guided tour">
      {rect ? (
        <div className="tb-tour-spot" style={{ top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2, borderRadius: rect.radius ? rect.radius + pad : 10 }} aria-hidden="true" />
      ) : (
        <div className="tb-tour-shade" aria-hidden="true" />
      )}
      <div className="tb-tour-bubble" style={style} key={current.id}>
        <img className="tb-tour-bot" src="/brand/tradrbot-128.png" alt="" />
        <div className="tb-tour-body">
          <p onClick={finish} aria-live="polite">{shown}{!typed && <span className="tb-tour-caret" />}</p>
          <div className="tb-tour-actions">
            {action}
            {counted && <span className="tb-tour-count">{shownSteps.indexOf(current) + 1}/{shownSteps.length}</span>}
          </div>
        </div>
        {counted && (
          <button type="button" className="tb-tour-close" aria-label="Skip the tour" title="Skip the tour" onClick={skip}><X size={14} /></button>
        )}
      </div>
    </div>,
    document.body,
  );
}
