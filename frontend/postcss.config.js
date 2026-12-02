import tailwindcss from "tailwindcss";
import autoprefixer from "autoprefixer";

// Chrome < 108 no entiende dvh/svh y descarta la altura entera: antes de cada una va la misma regla en vh.
const viewportFallback = () => ({
  postcssPlugin: "viewport-units-fallback",
  Declaration(decl) {
    if (!/\d(d|s|l)vh\b/.test(decl.value) || decl.prev()?.prop === decl.prop) return;
    decl.cloneBefore({ value: decl.value.replace(/(\d)(d|s|l)vh\b/g, "$1vh") });
  },
});
viewportFallback.postcss = true;

// Chrome < 111 no entiende color-mix() y descarta la declaración entera (un fondo queda transparente, p. ej. el reveal
// del NFT). Antes de cada una va la misma regla con el color que más pesa en cada mezcla.
const mixArgs = (s, start) => {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && depth-- === 0) return i;
  }
  return -1;
};
const splitTop = (s) => {
  const out = []; let depth = 0, last = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === "," && depth === 0) { out.push(s.slice(last, i).trim()); last = i + 1; }
  }
  return [...out, s.slice(last).trim()];
};
const dominant = (value) => {
  let i;
  while ((i = value.indexOf("color-mix(")) !== -1) {
    const end = mixArgs(value, i + 10);
    if (end === -1) return null;
    const [, a = "", b = ""] = splitTop(value.slice(i + 10, end));
    const pct = (part) => Number(part.match(/\s(\d+(?:\.\d+)?)%\s*$/)?.[1]);
    const strip = (part) => part.replace(/\s\d+(?:\.\d+)?%\s*$/, "").trim();
    const pa = pct(a), pb = pct(b);
    const weightA = !Number.isNaN(pa) ? pa : !Number.isNaN(pb) ? 100 - pb : 50;
    value = value.slice(0, i) + (weightA >= 50 ? strip(a) : strip(b)) + value.slice(end + 1);
  }
  return value;
};
const colorMixFallback = () => ({
  postcssPlugin: "color-mix-fallback",
  Declaration(decl) {
    if (!decl.value.includes("color-mix(") || decl.prev()?.prop === decl.prop) return;
    const value = dominant(decl.value);
    if (value) decl.cloneBefore({ value });
  },
});
colorMixFallback.postcss = true;

export default {
  plugins: [tailwindcss(), autoprefixer(), viewportFallback(), colorMixFallback()],
};
