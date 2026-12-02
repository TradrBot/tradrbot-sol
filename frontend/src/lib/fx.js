// Screen-wide color moments (flash, confetti, shake), DOM only so any code can fire them. Respect reduced motion.
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Full-screen color wash that fades out. */
export function flash(color = "#3dff8a", { strength = 0.28, ms = 650 } = {}) {
  if (typeof document === "undefined") return;
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true");
  el.style.cssText = `position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483000;pointer-events:none;` +
    `background:radial-gradient(circle at 50% 55%, ${color} 0%, transparent 70%);opacity:${reduced() ? strength / 2 : strength};` +
    `transition:opacity ${ms}ms ease-out;`;
  document.body.appendChild(el);
  requestAnimationFrame(() => requestAnimationFrame(() => { el.style.opacity = "0"; }));
  setTimeout(() => el.remove(), ms + 80);
}

/** Shakes the page (liquidation). */
export function shake(ms = 520) {
  if (reduced() || typeof document === "undefined") return;
  const root = document.getElementById("root");
  if (!root?.animate) return;
  root.animate(
    [0, -10, 9, -7, 6, -4, 2, 0].map((x, i) => ({ transform: `translate(${x}px, ${i % 2 ? 3 : -3}px)` })),
    { duration: ms, easing: "ease-out" },
  );
}

/** Confetti from the bottom center, on a throwaway canvas. */
export function confetti({ count = 140, colors = ["#3dff8a", "#ffd23d", "#5ee7ff", "#ff5edc", "#ffffff"], power = 1 } = {}) {
  if (reduced() || typeof document === "undefined") return;
  const canvas = document.createElement("canvas");
  const dpr = window.devicePixelRatio || 1;
  const w = window.innerWidth, h = window.innerHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  canvas.style.cssText = "position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:2147483001;pointer-events:none";
  canvas.setAttribute("aria-hidden", "true");
  document.body.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const parts = Array.from({ length: count }, () => {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * 1.3;
    const speed = (9 + Math.random() * 9) * power;
    return { x: w / 2 + (Math.random() - 0.5) * 80, y: h + 10, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
      r: 3 + Math.random() * 4, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4, c: colors[(Math.random() * colors.length) | 0] };
  });
  const start = performance.now();
  const frame = (now) => {
    const t = now - start;
    ctx.clearRect(0, 0, w, h);
    for (const p of parts) {
      p.vy += 0.32; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      ctx.globalAlpha = Math.max(0, 1 - t / 2600);
      ctx.fillStyle = p.c; ctx.fillRect(-p.r, -p.r / 2, p.r * 2, p.r);
      ctx.restore();
    }
    if (t < 2600) requestAnimationFrame(frame); else canvas.remove();
  };
  requestAnimationFrame(frame);
}

export const GREEN = "#3dff8a";
export const RED = "#ff3d5a";
export const GOLD = "#ffd23d";
