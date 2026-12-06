import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "@tanstack/react-router";
import { Check, Volume2, VolumeX, X } from "lucide-react";

import { API_URL, TESTNET } from "@/lib/backend.js";
import { isAddress } from "@/lib/dashboardData";
import { fetchBotByWallet } from "@/lib/tradrbotApi";
import { refreshBot } from "./BotAvatar";
import { tone, isMuted, setMuted as setAppMuted } from "@/lib/sfx";

// The moment a new account gets its TradrBot: right after the first deposit the keeper mints it; this shows it being
// "forged", rolls each trait like a slot reel (rare ones take longer and land harder), then reveals the finished bot.
// Shown once per wallet (localStorage); closing it early brings it back on the next visit.

const ROLL = ["background", "outfit", "eyes", "hair", "hat", "glasses", "accessory", "detail"];
const DRAW = ["background", "outfit", "_head", "eyes", "detail", "hair", "glasses", "hat", "accessory"];
const RARITY = {
  comun: { label: "Common", color: "#a1a1aa", tier: 0 },
  raro: { label: "Rare", color: "#60a5fa", tier: 1 },
  epic: { label: "Epic", color: "#c084fc", tier: 2 },
  legend: { label: "Legendary", color: "#f5c542", tier: 3 },
};
const WEIGHT = { comun: 100, raro: 25, epic: 6, legend: 1 };
// Chance that an optional layer is empty (contracts/scripts/nft-traits.ts).
const NONE = { hat: 0.5, glasses: 0.35, accessory: 0.4, detail: 0.3 };
const art = (file) => `${API_URL}/api/nft-art/${file}.webp`;
const seenKey = (addr) => `tb-bot-revealed:${addr.toLowerCase()}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const seen = (addr) => {
  try { return localStorage.getItem(seenKey(addr)) === "1"; } catch { return false; }
};
const markSeen = (addr) => {
  try { localStorage.setItem(seenKey(addr), "1"); } catch { /* shows again next visit */ }
};

/* --------------------------------------------------------------- sound: the app synth (lib/sfx), same mute switch */
const sfx = {
  tick: () => tone(1400 + Math.random() * 500, { dur: 0.03, type: "square", gain: 0.012 }),
  lock: (tier) => [523, 659, 784, 1047, 1319].slice(0, tier + 2).forEach((f, i) => tone(f, { at: i * 0.06, dur: 0.22 + tier * 0.08, gain: 0.05 + tier * 0.012 })),
  fanfare: () => {
    [523, 659, 784, 1047].forEach((f, i) => tone(f, { at: i * 0.09, dur: 0.5, gain: 0.05 }));
    [1047, 1319, 1568].forEach((f) => tone(f, { at: 0.42, dur: 1.1, gain: 0.035 }));
  },
};

/* --------------------------------------------------------------- confetti */
function burst(canvas, colors, { count = 180, origin = [0.5, 0.45], power = 1 } = {}) {
  if (!canvas || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const ctx = canvas.getContext("2d");
  const dpr = devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
  const W = canvas.width;
  const H = canvas.height;
  const parts = Array.from({ length: count }, () => {
    const a = Math.random() * Math.PI * 2;
    const v = (6 + Math.random() * 12) * power * dpr;
    return {
      x: origin[0] * W, y: origin[1] * H, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 7 * dpr,
      w: (5 + Math.random() * 6) * dpr, h: (8 + Math.random() * 8) * dpr, r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4,
      c: colors[Math.floor(Math.random() * colors.length)], life: 1,
    };
  });
  const step = () => {
    ctx.clearRect(0, 0, W, H);
    let alive = 0;
    for (const p of parts) {
      if (p.life <= 0) continue;
      alive++;
      p.vy += 0.35 * dpr;
      p.vx *= 0.985;
      p.vy *= 0.985;
      p.x += p.vx;
      p.y += p.vy;
      p.r += p.vr;
      p.life -= 0.006;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life * 1.5));
      ctx.translate(p.x, p.y);
      ctx.rotate(p.r);
      ctx.fillStyle = p.c;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.cos(p.r * 2));
      ctx.restore();
    }
    if (alive) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* --------------------------------------------------------------- the reveal */
function useArtTable() {
  const [table, setTable] = useState(null);
  useEffect(() => {
    fetch(`${API_URL}/api/nft-art/table.json`).then((r) => r.json()).then((t) => {
      setTable(Object.fromEntries(t.layers.map((l) => [l.key, l])));
      // Warm the cache so the reels never show a blank frame.
      t.layers.forEach((l) => l.options.forEach((o) => { new Image().src = art(o.file); }));
      new Image().src = art("_cabeza");
    }).catch(() => {});
  }, []);
  return table;
}

/** "1 in N" for one piece of a layer, from the mint weights. */
function odds(table, key, rarity) {
  const opts = table?.[key]?.options;
  if (!opts) return null;
  const total = opts.reduce((s, o) => s + WEIGHT[o.rarity], 0);
  const p = (WEIGHT[rarity] / total) * (1 - (NONE[key] ?? 0));
  return Math.max(2, Math.round(1 / p));
}

function BotReveal({ address, onClose }) {
  const table = useArtTable();
  const [phase, setPhase] = useState("forging"); // forging → roll → done
  const [bot, setBot] = useState(null); // { id, layers: [{ key, file, label, rarity }] }
  const [shown, setShown] = useState({}); // key → file on the portrait
  const [spinning, setSpinning] = useState(null); // key of the reel turning now
  const [chips, setChips] = useState([]); // locked traits, in roll order
  const [flash, setFlash] = useState(null); // rarity color of the last lock
  const [shake, setShake] = useState(false);
  const [slow, setSlow] = useState(false);
  const [muted, setMuted] = useState(isMuted);
  const mutedRef = useRef(muted);
  const skip = useRef(false);
  const confetti = useRef(null);
  const play = useCallback((name, ...a) => { if (!mutedRef.current) sfx[name](...a); }, []);

  useEffect(() => {
    mutedRef.current = muted;
    setAppMuted(muted);
  }, [muted]);

  // Forging: wait for the keeper's mint (it lands a few seconds after the deposit).
  useEffect(() => {
    let live = true;
    const slowTimer = setTimeout(() => setSlow(true), 30_000);
    (async () => {
      const started = Date.now();
      while (live) {
        try {
          const found = await fetchBotByWallet(address);
          const res = await fetch(`${API_URL}/api/nft/${found.id}/layers`);
          if (res.ok) {
            const data = await res.json();
            // Let the forge breathe a moment even when the bot is already there.
            await wait(Math.max(0, 1800 - (Date.now() - started)));
            if (live) {
              setBot(data);
              setPhase("roll");
            }
            return;
          }
        } catch { /* not minted yet */ }
        await wait(2500);
      }
    })();
    return () => {
      live = false;
      clearTimeout(slowTimer);
    };
  }, [address]);

  // Roll: one reel per trait, in order; rarer pieces spin longer and land with more noise.
  useEffect(() => {
    if (phase !== "roll" || !bot || !table) return undefined;
    let live = true;
    const byKey = Object.fromEntries(bot.layers.map((l) => [l.key, l]));
    (async () => {
      for (const key of ROLL) {
        const piece = byKey[key];
        if (!piece || !live) continue;
        const r = RARITY[piece.rarity];
        if (!skip.current) {
          const pool = table[key].options;
          setSpinning(key);
          const frames = 14 + r.tier * 7;
          let last = null;
          for (let i = 0; i < frames && live && !skip.current; i++) {
            let pick;
            do pick = pool[Math.floor(Math.random() * pool.length)].file; while (pool.length > 1 && pick === last);
            last = pick;
            setShown((s) => ({ ...s, [key]: pick }));
            play("tick");
            // Eases out: fast at first, then each frame lingers longer before the stop.
            await wait(45 + Math.pow(i / frames, 2.6) * (220 + r.tier * 90));
          }
        }
        if (!live) return;
        setSpinning(null);
        setShown((s) => ({ ...s, [key]: piece.file }));
        setChips((c) => [...c, piece]);
        if (!skip.current) {
          play("lock", r.tier);
          setFlash(r.color);
          if (r.tier >= 2) {
            setShake(true);
            burst(confetti.current, [r.color, "#ffffff"], { count: 60 + r.tier * 30, origin: [0.32, 0.45], power: 0.7 });
          }
          await wait(380 + r.tier * 420);
          setShake(false);
          setFlash(null);
        }
      }
      if (!live) return;
      setPhase("done");
      play("fanfare");
      const best = bestOf(bot.layers);
      burst(confetti.current, [best.color, "#ffffff", "#4ade80", "#f5c542", "#60a5fa"], { count: 240, origin: [0.32, 0.4], power: 1.1 });
      setTimeout(() => burst(confetti.current, [best.color, "#ffffff"], { count: 120, origin: [0.7, 0.3], power: 0.8 }), 450);
      markSeen(address);
      refreshBot(address);
    })();
    return () => { live = false; };
  }, [phase, bot, table, address, play]);

  const close = () => {
    if (phase === "done") markSeen(address);
    onClose();
  };
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && close();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  const best = bot ? bestOf(bot.layers) : RARITY.comun;
  const total = bot?.layers.length ?? 0;
  const glow = phase === "done" ? best.color : flash ?? "#ffffff";

  return createPortal(
    <div className={`tb-reveal is-${phase}${shake ? " is-shake" : ""}`} role="dialog" aria-modal="true" aria-label="Your TradrBot" style={{ "--glow": glow }}>
      <div className="tb-reveal-rays" aria-hidden />
      <canvas ref={confetti} className="tb-reveal-confetti" aria-hidden />
      <div className="tb-reveal-bar">
        <button type="button" aria-label={muted ? "Sound on" : "Sound off"} onClick={() => setMuted(!muted)}>
          {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
        </button>
        <button type="button" aria-label="Close" onClick={close}><X size={20} /></button>
      </div>

      <div className="tb-reveal-stage">
        <div className="tb-reveal-portrait">
          <div className="tb-reveal-frame">
            {DRAW.map((key) => {
              const file = key === "_head" ? "_cabeza" : shown[key];
              if (!file) return null;
              return <img key={key} src={art(file)} alt="" className={spinning === key ? "is-spinning" : ""} draggable={false} />;
            })}
            {phase === "forging" && <div className="tb-reveal-scan" aria-hidden />}
            {flash && <div key={chips.length} className="tb-reveal-flash" aria-hidden />}
          </div>
          {phase === "done" && <div className="tb-reveal-id">#{bot.id}</div>}
        </div>

        <div className="tb-reveal-side">
          {phase === "forging" && (
            <>
              <p className="tb-reveal-kicker">Account activated</p>
              <h2>Minting your TradrBot…</h2>
              <ol className="tb-reveal-steps">
                <li className="is-done"><Check size={14} /> First deposit confirmed</li>
                <li className="is-now"><span /> Rolling eight traits on-chain</li>
                <li><span /> Minting to your wallet</li>
              </ol>
              <p className="tb-reveal-note">{slow ? "Taking longer than usual. You can close this; your bot will be waiting." : "One bot per trader. Nobody else will ever have yours."}</p>
            </>
          )}
          {phase === "roll" && (
            <>
              <p className="tb-reveal-kicker">Rolling traits · {chips.length}/{total}</p>
              <h2>{spinning ? `${table?.[spinning]?.label ?? ""}…` : "Locking in"}</h2>
              <TraitList chips={chips} table={table} />
              <button type="button" className="tb-reveal-skip" onClick={() => { skip.current = true; }}>Skip</button>
            </>
          )}
          {phase === "done" && (
            <>
              <p className="tb-reveal-kicker">It's yours</p>
              <h2>TradrBot #{bot.id}</h2>
              <span className="tb-reveal-badge" style={{ "--c": best.color }}>{best.label === "Common" ? "Season 1" : `${best.label} pull`}</span>
              <TraitList chips={chips} table={table} />
              <div className="tb-reveal-actions">
                <button type="button" className="is-primary" onClick={close}>Start trading</button>
                <Link to="/profile" onClick={close}>View profile</Link>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function bestOf(layers) {
  return layers.reduce((b, l) => (RARITY[l.rarity].tier > b.tier ? RARITY[l.rarity] : b), RARITY.comun);
}

function TraitList({ chips, table }) {
  return (
    <ul className="tb-reveal-traits">
      {chips.map((c) => {
        const r = RARITY[c.rarity];
        const n = r.tier ? odds(table, c.key, c.rarity) : null;
        return (
          <li key={c.key} style={{ "--c": r.color }} className={`is-tier${r.tier}`}>
            <span>{table?.[c.key]?.label ?? c.key}</span>
            <strong>{c.label}</strong>
            <em>{r.label}{n ? ` · 1 in ${n}` : ""}</em>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Opens the reveal once per wallet: as soon as the account is activated (first deposit) and no other sheet is open.
 * On testnet, `?reveal` replays it for the connected wallet and `?reveal=<address>` for any wallet (testing and demos).
 */
export default function BotRevealWatcher({ address, activated, blocked }) {
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const replay = TESTNET ? new URLSearchParams(location.search).get("reveal") : null;
  const demo = isAddress(replay) ? replay : null;
  const who = demo ?? address;
  useEffect(() => {
    if (!who || dismissed || open || blocked) return;
    if (demo || replay != null) { if (demo || activated) setOpen(true); return undefined; }
    if (!activated || seen(who)) return undefined;
    // A wallet holding a one-of-one gets no season bot: nothing to reveal (and the reveal would wait forever).
    let live = true;
    fetchBotByWallet(who).then(
      (b) => { if (!live) return; if (b?.oneOfOne) markSeen(who); else setOpen(true); },
      () => { if (live) setOpen(true); },
    );
    return () => { live = false; };
  }, [who, demo, replay, activated, blocked, dismissed, open]);
  if (!open) return null;
  return <BotReveal address={who} onClose={() => { setOpen(false); setDismissed(true); }} />;
}
