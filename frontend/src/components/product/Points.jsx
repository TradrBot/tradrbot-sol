import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "@tanstack/react-router";
import { Sparkles } from "lucide-react";

import { fmtPoints, holdProgress, POINTS } from "@/lib/points";

/** Counts from the last shown value to `value` (ease-out), for every number that moves. */
function useCountUp(value, ms = 900) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    let raf;
    const step = (t) => {
      const k = Math.min(1, (t - start) / ms);
      const v = a + (value - a) * (1 - Math.pow(1 - k, 3));
      setShown(v);
      from.current = v;
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, ms]);
  return shown;
}

/**
 * The season's points, always in the header. Adds what a trade just earned right away (the indexer confirms it a few
 * seconds later) and pulses when it goes up.
 */
export function PointsChip({ total }) {
  const [extra, setExtra] = useState({ base: total, add: 0 });
  const [pulse, setPulse] = useState(0);
  const [target, setTarget] = useState(null);
  useEffect(() => {
    const onPoints = (e) => {
      if (!e.detail.points) return;
      const points = e.detail.points;
      // The number grows when the burst lands on the chip. A bonus is already in the server's total: just pulse.
      setTimeout(() => {
        if (!e.detail.counted) setExtra((x) => ({ base: total, add: (x.base === total ? x.add : 0) + points }));
        setPulse((p) => p + 1);
      }, 1300);
    };
    addEventListener("tb-points", onPoints);
    return () => removeEventListener("tb-points", onPoints);
  }, [total]);
  const value = Math.max(total, extra.base + extra.add);
  useEffect(() => setTarget(value), [value]);
  const shown = useCountUp(target ?? value, 1100);
  return (
    <Link
      to="/points"
      id="tb-points-chip"
      className={`tb-points-chip${pulse ? " is-pulse" : ""}`}
      key={pulse}
      title="TradrBot Points · Season 1. Points are points 👀"
    >
      <Sparkles size={14} />
      <strong>{fmtPoints(shown)}</strong>
      <span>pts</span>
    </Link>
  );
}

/** "+50 PTS" over the screen for a moment when a trade closes, then it flies into the header chip. */
export function PointsBurst() {
  const [burst, setBurst] = useState(null);
  useEffect(() => {
    let timer;
    const onPoints = (e) => {
      clearTimeout(timer);
      const chip = document.getElementById("tb-points-chip")?.getBoundingClientRect();
      setBurst({ ...e.detail, key: Date.now(), to: chip ? { x: chip.left + chip.width / 2, y: chip.top + chip.height / 2 } : null });
      timer = setTimeout(() => setBurst(null), e.detail.label ? 3200 : e.detail.points ? 2200 : 2600);
    };
    addEventListener("tb-points", onPoints);
    return () => { removeEventListener("tb-points", onPoints); clearTimeout(timer); };
  }, []);
  if (!burst) return null;
  return createPortal(<Burst {...burst} />, document.body);
}

function Burst({ points, notional, heldMs, to, liquidated, label }) {
  const shown = useCountUp(points, 650);
  const ref = useRef(null);
  const zero = points === 0;
  useEffect(() => {
    if (zero || !to || !ref.current) return;
    const box = ref.current.getBoundingClientRect();
    ref.current.style.setProperty("--dx", `${to.x - (box.left + box.width / 2)}px`);
    ref.current.style.setProperty("--dy", `${to.y - (box.top + box.height / 2)}px`);
    ref.current.classList.add("is-fly");
  }, [zero, to]);
  const full = heldMs >= POINTS.fullHoldMs;
  const mins = Math.floor(heldMs / 60_000);
  const held = mins ? `${mins}m ${Math.floor((heldMs % 60_000) / 1000)}s` : `${Math.floor(heldMs / 1000)}s`;
  return (
    <div className={`tb-pts-burst${zero ? " is-zero" : ""}`} role="status" aria-live="polite">
      <div ref={ref} className="tb-pts-burst-num">
        <span>+{fmtPoints(zero ? 0 : shown)}</span>
        <em>PTS</em>
      </div>
      <p>
        {label
          ? label
          : liquidated
          ? `Liquidated · $${fmtPoints(notional)} volume · full points`
          : zero
            ? "Closed under a minute · hold 1m+ to earn points"
            : `$${fmtPoints(notional)} volume · held ${held} · ${full ? "full points" : `${Math.round(holdProgress(heldMs) * 100)}% · hold 5m for full`}`}
      </p>
    </div>
  );
}
