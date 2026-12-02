// When the tab is in the background, the bot talks from the tab title so the user comes back. The favicon (TradrBot's
// face) sits right next to it, so a line reads "<face> Bot: …". While hidden the title blinks between the bot's line
// and the live price of the market that was open, and keeps doing it until the user comes back.
const LINES = [
  "Bot: {coin} is waiting for you",
  "Bot: {coin} is moving. You're not.",
  "Bot: come back, degen",
  "Bot: 1000× is lonely without you",
  "Bot: {coin} just did something. Look.",
  "Bot: the chart misses you",
  "Bot: someone just won. Could've been you.",
  "Bot: one more trade?",
];
const BACK = "Bot: welcome back!";
const BLINK_MS = 1500; // line ⇄ price
const LINE_MS = 9000; // a new line every few blinks

let price = null; // { coin, text }: the title the page wants when visible, e.g. "3,412.50 ETH · TradrBot"
let away = false;
let render = () => {};

/** The price ticker title (useTabTitle). While the tab is hidden it only feeds the blinking, it doesn't take over. */
export function setTabPrice(coin, text) {
  price = { coin, text };
  if (away) render();
  else document.title = text;
}

export function installTabBot() {
  if (typeof document === "undefined") return;
  let wait = null;
  let blink = null;
  let lineTimer = null;
  let i = 0;
  let showLine = true;
  const line = () => LINES[i % LINES.length].replace("{coin}", price?.coin ?? "BTC");
  // "59,231.50 BTC"; with no price yet, the plain "BTC · TradrBot".
  const priceTitle = () => (price ? (/\d/.test(price.text) ? price.text.replace(" · TradrBot", "") : price.text) : "TradrBot");
  render = () => { document.title = showLine ? line() : priceTitle(); };
  const stop = () => { clearTimeout(wait); clearInterval(blink); clearInterval(lineTimer); wait = blink = lineTimer = null; };

  document.addEventListener("visibilitychange", () => {
    stop();
    if (document.hidden) {
      i = Math.floor(Math.random() * LINES.length);
      // Wait a moment: switching tabs for a second shouldn't nag. From then on it stays until the user is back.
      wait = setTimeout(() => {
        away = true;
        showLine = true;
        render();
        blink = setInterval(() => { showLine = !showLine; render(); }, BLINK_MS);
        lineTimer = setInterval(() => { i++; }, LINE_MS);
      }, 2000);
    } else {
      const talked = away;
      away = false;
      const base = price?.text ?? "TradrBot";
      if (!talked) { document.title = base; return; }
      document.title = BACK;
      setTimeout(() => { if (!document.hidden) document.title = price?.text ?? base; }, 1800);
    }
  });
}
