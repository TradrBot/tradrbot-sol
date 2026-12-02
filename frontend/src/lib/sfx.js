// App sounds: small Web Audio synth, no files to load. One switch for the whole app ("tb-sound" in localStorage),
// shared with the NFT reveal. Browsers only start audio after a user gesture: the first tap unlocks it.
let ctx;
let master;
const listeners = new Set();
let muted = (() => { try { return localStorage.getItem("tb-sound") === "off"; } catch { return false; } })();

function audio() {
  try {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain();
      master.gain.value = 0.9;
      master.connect(ctx.destination);
    }
    if (ctx.state === "suspended") void ctx.resume();
    return ctx;
  } catch {
    return null;
  }
}

export const isMuted = () => muted;
export function setMuted(next) {
  muted = !!next;
  try { localStorage.setItem("tb-sound", muted ? "off" : "on"); } catch { /* per visit */ }
  listeners.forEach((fn) => fn(muted));
}
export function onMutedChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** One enveloped oscillator. `to` glides the pitch; `at` delays it (seconds). */
export function tone(freq, { dur = 0.12, type = "triangle", gain = 0.05, at = 0, to, attack = 0.005 } = {}) {
  const c = audio();
  if (!c || muted) return;
  const t = c.currentTime + at;
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(master);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

/** Short filtered noise burst (whooshes, impacts). */
function noise({ dur = 0.2, gain = 0.05, at = 0, freq = 1200, to, q = 0.8, type = "bandpass" } = {}) {
  const c = audio();
  if (!c || muted) return;
  const t = c.currentTime + at;
  const buffer = c.createBuffer(1, Math.ceil(c.sampleRate * dur), c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource();
  src.buffer = buffer;
  const filter = c.createBiquadFilter();
  filter.type = type;
  filter.Q.value = q;
  filter.frequency.setValueAtTime(freq, t);
  if (to) filter.frequency.exponentialRampToValueAtTime(to, t + dur);
  const g = c.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(filter).connect(g).connect(master);
  src.start(t);
}

const C = { C5: 523.25, E5: 659.25, G5: 783.99, A5: 880, C6: 1046.5, E6: 1318.5, G6: 1568, C7: 2093 };
let lastTap = 0;

export const sfx = {
  /** Any button: a short, bright click. */
  tap: () => {
    const now = performance.now();
    if (now - lastTap < 40) return; // one click per tap, even when a handler also plays
    lastTap = now;
    tone(1800 + Math.random() * 200, { dur: 0.035, type: "square", gain: 0.018 });
    tone(900, { dur: 0.05, type: "sine", gain: 0.03 });
  },
  /** Slider/leverage step: pitch climbs with how far along it is (0..1). */
  step: (amount = 0.5) => tone(300 + 1500 * Math.min(1, Math.max(0, amount)), { dur: 0.04, type: "square", gain: 0.014 }),
  long: () => { tone(C.E5, { dur: 0.08, gain: 0.05 }); tone(C.C6, { dur: 0.12, gain: 0.05, at: 0.05 }); },
  short: () => { tone(C.C6, { dur: 0.08, gain: 0.05 }); tone(C.E5, { dur: 0.12, gain: 0.05, at: 0.05 }); },
  /** Order sent, waiting for the relayer. */
  submit: () => { noise({ dur: 0.18, gain: 0.05, freq: 600, to: 4000 }); tone(440, { dur: 0.16, type: "sawtooth", gain: 0.02, to: 1200 }); },
  /** Position opened: punchy rising arpeggio + sparkle. */
  open: () => {
    [C.C5, C.E5, C.G5, C.C6].forEach((f, i) => tone(f, { at: i * 0.045, dur: 0.18, type: "square", gain: 0.03 }));
    tone(C.C7, { at: 0.2, dur: 0.35, type: "sine", gain: 0.04 });
    noise({ at: 0.18, dur: 0.12, gain: 0.025, freq: 8000, type: "highpass" });
  },
  /** Closed in profit: coin cascade, bigger for bigger wins. */
  win: (size = 1) => {
    const coins = Math.min(10, 3 + Math.round(size));
    for (let i = 0; i < coins; i++) {
      const at = i * 0.07;
      tone(C.E6 + Math.random() * 300, { at, dur: 0.07, type: "square", gain: 0.03 });
      tone(C.G6 * 1.5, { at: at + 0.05, dur: 0.18, type: "sine", gain: 0.03 });
    }
    [C.C6, C.E6, C.G6].forEach((f) => tone(f, { at: coins * 0.07, dur: 0.6, type: "triangle", gain: 0.035 }));
  },
  /** Closed at a loss: a soft "aw" slide down. */
  loss: () => { tone(C.G5, { dur: 0.35, type: "triangle", gain: 0.05, to: C.C5 * 0.75 }); tone(C.E5 * 0.5, { at: 0.12, dur: 0.4, type: "sine", gain: 0.04 }); },
  /** Liquidated: alarm, impact, sad trombone. Loud on purpose. */
  liquidation: () => {
    for (let i = 0; i < 3; i++) tone(880, { at: i * 0.16, dur: 0.12, type: "square", gain: 0.035, to: 660 });
    noise({ at: 0.5, dur: 0.5, gain: 0.12, freq: 180, to: 60, type: "lowpass", q: 1 });
    tone(110, { at: 0.5, dur: 0.6, type: "sine", gain: 0.12, to: 40 });
    [392, 370, 349, 262].forEach((f, i) => tone(f, { at: 0.9 + i * 0.32, dur: i === 3 ? 0.9 : 0.3, type: "sawtooth", gain: 0.03, to: i === 3 ? 200 : undefined }));
  },
  /** Money in: register "cha-ching". */
  deposit: () => {
    noise({ dur: 0.06, gain: 0.05, freq: 3000, q: 4 });
    tone(C.A5, { at: 0.06, dur: 0.12, type: "square", gain: 0.03 });
    tone(C.E6, { at: 0.14, dur: 0.5, type: "sine", gain: 0.05 });
    tone(C.A5 * 2, { at: 0.14, dur: 0.5, type: "triangle", gain: 0.03 });
  },
  /** Leverage crossed into a hotter tier: higher and louder each time. */
  tierUp: (level = 0) => {
    const base = 440 * Math.pow(2, level / 4);
    [1, 1.25, 1.5, 2].forEach((m, i) => tone(base * m, { at: i * 0.04, dur: 0.12, type: level >= 5 ? "sawtooth" : "square", gain: 0.022 + level * 0.003 }));
    if (level >= 6) noise({ at: 0.1, dur: 0.25, gain: 0.04, freq: 300, to: 3000 });
  },
  /** Points earned: quick level-up chime. */
  points: () => [C.G5, C.C6, C.E6, C.G6].forEach((f, i) => tone(f, { at: i * 0.06, dur: 0.15, type: "triangle", gain: 0.035 })),
  error: () => { tone(160, { dur: 0.12, type: "square", gain: 0.03 }); tone(150, { at: 0.13, dur: 0.18, type: "square", gain: 0.03 }); },
  /** Toggle on/off. */
  toggle: (on) => tone(on ? 1200 : 700, { dur: 0.06, type: "sine", gain: 0.04, to: on ? 1600 : 500 }),
};

/** Every button, link-button and chip in the app clicks. Installed once from main.jsx. */
export function installTapSounds() {
  const handler = (event) => {
    if (event.button != null && event.button !== 0) return;
    const el = event.target.closest?.("button, [role=button], [role=tab], a, input[type=checkbox], input[type=radio], label");
    if (!el || el.disabled || el.closest("[data-silent]")) return;
    sfx.tap();
  };
  document.addEventListener("pointerdown", handler, { capture: true, passive: true });
}
