import { useEffect, useRef } from 'react';

// A slow-drifting network of nodes behind the landing; now and then a signal runs along one of the links.
// Colors come from the landing's CSS tokens, so it follows the theme. Still frame when motion is reduced.
const LINK = 150;

export default function LabField({ className }) {
  const canvas = useRef(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el.getContext('2d');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let width = 0, height = 0, nodes = [], pulses = [], frame = 0, last = 0, nextPulse = 0;

    const seed = () => {
      const count = Math.round(Math.min(40, (width * height) / 36000));
      nodes = Array.from({ length: count }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 0.05,
        vy: (Math.random() - 0.5) * 0.05,
        r: 1.2,
      }));
      pulses = [];
    };
    const resize = () => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      width = el.clientWidth;
      height = el.clientHeight;
      el.width = width * dpr;
      el.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      seed();
      if (reduced) draw(0);
    };
    const tokens = () => {
      const style = getComputedStyle(el);
      return { ink: style.getPropertyValue('--tb-field').trim() || '#9aa0aa', accent: style.getPropertyValue('--tb-accent').trim() || '#0b0b0c' };
    };

    function draw(time) {
      const { ink, accent } = tokens();
      ctx.clearRect(0, 0, width, height);
      const dt = Math.min(48, time - last || 16);
      last = time;

      for (const n of nodes) {
        if (!reduced) {
          n.x += n.vx * dt;
          n.y += n.vy * dt;
          if (n.x < 0 || n.x > width) n.vx *= -1;
          if (n.y < 0 || n.y > height) n.vy *= -1;
        }
      }

      const links = [];
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (d > LINK) continue;
          links.push([a, b]);
          ctx.globalAlpha = (1 - d / LINK) * 0.18;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }

      ctx.fillStyle = ink;
      for (const n of nodes) {
        ctx.globalAlpha = 0.45;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fill();
      }

      if (!reduced && time > nextPulse && links.length) {
        const [a, b] = links[Math.floor(Math.random() * links.length)];
        pulses.push({ a, b, t: 0 });
        nextPulse = time + 1800 + Math.random() * 2200;
      }
      ctx.fillStyle = accent;
      pulses = pulses.filter((p) => (p.t += dt / 2200) < 1);
      for (const p of pulses) {
        const x = p.a.x + (p.b.x - p.a.x) * p.t;
        const y = p.a.y + (p.b.y - p.a.y) * p.t;
        ctx.globalAlpha = Math.sin(p.t * Math.PI) * 0.7;
        ctx.beginPath();
        ctx.arc(x, y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    const loop = (time) => {
      if (!document.hidden) draw(time);
      frame = requestAnimationFrame(loop);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    if (!reduced) frame = requestAnimationFrame(loop);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  return <canvas ref={canvas} className={className} aria-hidden="true" />;
}
