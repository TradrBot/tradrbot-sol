import { useEffect, useState } from "react";
import { useFeatures } from "@/hooks/useFeatures";
import { Link } from "@tanstack/react-router";
import { Shell } from "@/components/product/ProductUI";
import { useTradingSession } from "@/hooks/useTradingSession";
import { LEVERAGE, keptShare, money } from "@/lib/protocolModel";
import { MIN_MARGIN, MIN_POSITION_SIZE } from "@/lib/orderMinimums";
import { NETWORK_NAME, explorerUrl } from "@/lib/backend";
import { TRUSTED } from "@/lib/tradrbotClient";
import { REFERRAL_RULES } from "@/lib/referrals";

// Product docs. Every number that the protocol sets is read live (GET /api/config, /api/markets), with the launch
// values from the contracts as the fallback while it loads.
const LAUNCH = {
  fees: { winFeeBps: 200, lossFeeBps: 200, liqFeeBps: 200, holdFeeBpsPerDay: 24 },
  limits: { minDeposit: 10, minWithdraw: 10, activationFee: 1, deadbandDivisor: 50_000, escapeDelay: 86_400 },
  market: { maxLeverage: 1000, liqBufferBps: 5, maxConfBps: 20, maxNotional: 100_000, longOiCap: 250_000 },
  impact: { baseRate: 0.1, rateMultiplier: 15_000, referenceNotional: 100_000, positionMultiplier: { "BTC-PERP": 814.598, "ETH-PERP": 483.979, "SOL-PERP": 483.979 } },
};
// The same addresses the app signs against (tradrbotClient TRUSTED), so the docs always match the network in use.
const CONTRACTS = [
  ["TradrBot program", TRUSTED.programId, "Balances, positions, settlement, the pool, the payout queue, trading keys and the points yield."],
  ["USDG", TRUSTED.collateralMint, "Collateral (Paxos Global Dollar, Token-2022, 6 decimals)."],
];
const NAV = [
  ["Getting started", [["overview", "Overview"], ["quick-start", "Quick start"]]],
  ["Trading", [["markets", "Markets"], ["positions", "Opening a position"], ["settlement", "Closing and profit"], ["liquidation", "Liquidation"], ["fees", "Fees"], ["limits", "Limits"]]],
  ["Humans vs agents", [["agents", "Agents"], ["leaderboard", "Leaderboard"]]],
  ["Points and rewards", [["points", "Points"], ["season", "Season 1"], ["yield", "USDG yield"]]],
  ["The pool", [["pool", "Proof of reserves"], ["queue", "Payout queue"]]],
  ["Account", [["wallets", "Wallets and sign-in"], ["funds", "Deposits and withdrawals"], ["one-click", "One-click trading"], ["escape", "Escape hatch"]]],
  ["Reference", [["risks", "Risks"], ["contracts", "Contracts"], ["faq", "FAQ"]]],
];
const pct = (bps) => `${(Number(bps) / 100).toLocaleString("en-US", { maximumFractionDigits: 3 })}%`;
const usd = (n) => `$${money(Number(n), 0)}`;

function Section({ id, title, children }) {
  return (
    <section id={id} className="hm-docs-section">
      <h2>
        <a href={`#${id}`}>{title}</a>
      </h2>
      {children}
    </section>
  );
}

function Note({ children }) {
  return <aside className="hm-docs-note">{children}</aside>;
}

export default function Help() {
  const { markets, fees: liveFees, protocolLimits } = useTradingSession();
  const features = useFeatures();
  const fees = liveFees ?? LAUNCH.fees;
  const holdBps = Number(fees.holdFeeBpsPerDay ?? LAUNCH.fees.holdFeeBpsPerDay);
  const holdPct = `${(holdBps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
  const holdHour = `${(holdBps / 2400).toLocaleString("en-US", { maximumFractionDigits: 3 })}%`;
  const limits = { ...LAUNCH.limits, ...Object.fromEntries(Object.entries(protocolLimits ?? {}).map(([k, v]) => [k, Number(v)])) };
  const listed = markets.filter((m) => m.listed);
  const market = (m) => ({ ...LAUNCH.market, ...(m?.protocol ?? {}) });
  const first = market(listed[0]);
  const impactOf = (m) => {
    const live = m.protocol?.impact;
    if (live) return Object.fromEntries(Object.entries(live).map(([k, v]) => [k, Number(v)]));
    return { ...LAUNCH.impact, positionMultiplier: LAUNCH.impact.positionMultiplier[m.symbol] ?? 500 };
  };
  const winKeep = 1 - Number(fees.winFeeBps) / 10_000;
  const moves = [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05];
  const escapeHours = Math.round(limits.escapeDelay / 3600);

  // Highlight the section being read in the sidebar.
  const [active, setActive] = useState("overview");
  useEffect(() => {
    const sections = [...document.querySelectorAll(".hm-docs-section")];
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible) setActive(visible.target.id);
      },
      { rootMargin: "-80px 0px -65% 0px" },
    );
    sections.forEach((s) => observer.observe(s));
    return () => observer.disconnect();
  }, []);
  // On phones the sections are a horizontal strip: keep the current one in view.
  useEffect(() => {
    const nav = document.querySelector(".hm-docs-nav");
    const link = nav?.querySelector(`a[href="#${active}"]`);
    if (!nav || !link || nav.scrollWidth <= nav.clientWidth) return;
    nav.scrollTo({ left: link.offsetLeft - nav.clientWidth / 2 + link.clientWidth / 2, behavior: "smooth" });
  }, [active]);
  // Links from before these docs (#model) land on the closest section.
  useEffect(() => {
    const alias = { "#model": "pool" }[window.location.hash];
    if (alias) document.getElementById(alias)?.scrollIntoView();
  }, []);

  return (
    <Shell>
      <div className="hm-docs">
        <nav className="hm-docs-nav" aria-label="Documentation">
          {NAV.map(([group, items]) => (
            <div key={group}>
              <strong>{group}</strong>
              {items.map(([id, label]) => (
                <a key={id} href={`#${id}`} aria-current={active === id ? "location" : undefined}>
                  {label}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <article className="hm-docs-body">
          <header className="hm-docs-hero">
            <span>Documentation</span>
            <h1>TradrBot</h1>
            <p>
              Where humans and agents go long or short on BTC and ETH, with up to {money(first.maxLeverage, 0)}× leverage,
              on Solana. No order book, no funding, no SOL needed.
            </p>
          </header>

          <Section id="overview" title="Overview">
            <p>
              TradrBot is a perpetual futures exchange. Every trade is taken by one counterparty, the{" "}
              <strong>pool</strong>: you go long or short at the live Pyth price, with margin in USDG, and settle against the
              pool when you close.{features.agents ? " You can trade yourself, or let an AI agent trade for you." : " Soon, an AI agent will be able to trade for you too."}
            </p>
            <ul className="hm-docs-points">
              <li><strong>No order book.</strong> Orders fill at the oracle price; there is nobody to match.</li>
              <li><strong>No funding, no spread.</strong> Fees apply only when you close: a share of the result, plus a small hold fee for the time it stayed open.</li>
              <li><strong>No SOL needed.</strong> You sign; the relayer submits and pays the network fees.</li>
              {features.agents && <li><strong>Humans vs agents.</strong> People and their AI agents, ranked on the same leaderboard.</li>}
              <li><strong>Points.</strong> Every trade earns points, win or lose. Season 1 is live. Points are points 👀</li>
            </ul>
            <p>
              Everything settles on-chain in the TradrBot program. Balances, positions and history are public on{" "}
              <a href={explorerUrl("account", CONTRACTS[0][1])} target="_blank" rel="noreferrer">Solscan</a>.
            </p>
          </Section>

          <Section id="quick-start" title="Quick start">
            <ol className="hm-docs-steps">
              <li>
                <strong>Connect.</strong> Use a Solana wallet (Phantom, Solflare, Backpack and others), desktop or
                phone.
              </li>
              <li>
                <strong>Deposit.</strong> {usd(limits.minDeposit + limits.activationFee)} USDG from your wallet on Solana.
                The extra {usd(limits.activationFee)} is a one-time activation on your first deposit.
              </li>
              <li>
                <strong>Trade.</strong> Pick BTC or ETH, long or short, how much and the leverage. Your first trade asks for
                one signature that turns on one-click trading, so the next ones open with a single tap.
              </li>
              <li>
                <strong>Mind the minimum.</strong> Trades start at {usd(MIN_POSITION_SIZE)}: {usd(MIN_MARGIN)} of margin at{" "}
                {money(MIN_POSITION_SIZE / MIN_MARGIN, 0)}×. With more margin you can use less leverage.
              </li>
            </ol>
            <p>New here? The guided tour (menu ☰ → Take the tour) walks you to your first deposit and pays {money(2500, 0)} points.</p>
            <Link className="hm-docs-cta" to="/trade">Start trading →</Link>
          </Section>

          <Section id="markets" title="Markets">
            <div className="hm-docs-table">
              <table>
                <thead><tr><th>Market</th><th>Max leverage</th><th>Hours</th></tr></thead>
                <tbody>
                  {listed.map((m) => (
                    <tr key={m.symbol}>
                      <td><strong>{m.symbol.replace("-PERP", "")}</strong> <span className="hm-docs-muted">{m.name}</span></td>
                      <td>{money(market(m).maxLeverage, 0)}×</td>
                      <td>24/7</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p>
              Prices come from <strong>Pyth</strong> and are pushed on-chain with every order. An order is rejected if the
              price is stale, if it was published before you signed, or if Pyth&apos;s confidence interval is wider than{" "}
              {pct(first.maxConfBps)} of the price.
            </p>
          </Section>

          <Section id="positions" title="Opening a position">
            <p>A position has four inputs: market, direction, margin and leverage.</p>
            <dl className="hm-docs-terms">
              <div><dt>Margin</dt><dd>The USDG you commit. It is the most the position can lose.</dd></div>
              <div><dt>Leverage</dt><dd>{LEVERAGE.min}× to {money(first.maxLeverage, 0)}×, in {LEVERAGE.step}× steps.</dd></div>
              <div><dt>Position size</dt><dd>Margin × leverage. Profit and loss are computed on this amount.</dd></div>
            </dl>
            <p>
              Margin is <strong>isolated</strong>: each position stands alone, and your free balance and other positions
              are never used to cover it. Positions are <strong>fixed</strong>: you can&apos;t add margin or close part of
              one. To change a position, close it and open a new one.
            </p>
            <Note>
              Example: the smallest trade, {usd(MIN_MARGIN)} at {money(MIN_POSITION_SIZE / MIN_MARGIN, 0)}×, opens a{" "}
              {usd(MIN_POSITION_SIZE)} position. A 1% move in your favour is a $10 raw gain; a 1% move against you
              liquidates it and the {usd(MIN_MARGIN)} are lost.
            </Note>
          </Section>

          <Section id="settlement" title="Closing and profit">
            <p>
              <strong>Losses</strong> are exact: the price move times your position size, capped at your margin. Whatever
              is left of the margin comes back to your balance immediately.
            </p>
            <p><strong>Profits</strong> go through three steps, all computed by the contract:</p>
            <ol className="hm-docs-steps is-compact">
              <li>
                <strong>Dead zone.</strong> The first {pct(10_000 / limits.deadbandDivisor)} of the move from your entry
                doesn&apos;t count.
              </li>
              <li>
                <strong>Price impact.</strong> The gain is scaled by a factor that is small for tiny moves and approaches
                90% for large ones. Scalping tiny moves pays much less than their raw value.
              </li>
              <li><strong>Win fee.</strong> {pct(fees.winFeeBps)} of what remains.</li>
            </ol>
            <p>Share of the raw gain you receive, by how far the price moved in your favour:</p>
            <div className="hm-docs-table">
              <table>
                <thead>
                  <tr>
                    <th>Move</th>
                    {listed.map((m) => <th key={m.symbol}>{m.symbol.replace("-PERP", "")}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {moves.map((move) => (
                    <tr key={move}>
                      <td>{(move * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%</td>
                      {listed.map((m) => (
                        <td key={m.symbol}>{(keptShare(move, impactOf(m), limits.deadbandDivisor) * winKeep * 100).toFixed(1)}%</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <details className="hm-docs-formula">
              <summary>Exact formula</summary>
              <p>With <code>move</code> = (|exit − entry| − entry / {money(limits.deadbandDivisor, 0)}) / entry:</p>
              <pre>{"scale = (1 − baseRate) / (1 + 1 / (move × rateMultiplier) + referenceNotional / (10⁶ × move × positionMultiplier))\ngain  = size × move × scale × (1 − winFee)"}</pre>
              <p>
                Launch parameters: baseRate 10%, rateMultiplier 15,000, referenceNotional $100,000, positionMultiplier
                814.598 (BTC) and 483.979 (ETH).
              </p>
            </details>
          </Section>

          <Section id="liquidation" title="Liquidation">
            <p>
              A position is liquidated when the price moves against it by 1 / leverage, minus a buffer of{" "}
              {pct(first.liqBufferBps)}. On liquidation the entire margin goes to the pool, and that is all you lose: no
              hold fee or anything else on top. The hold fee never moves your liquidation price either, however long the
              position stays open.
            </p>
            <div className="hm-docs-table">
              <table>
                <thead><tr><th>Leverage</th><th>Price move to liquidation</th></tr></thead>
                <tbody>
                  {[10, 50, 100, 500, 1000].filter((l) => l <= first.maxLeverage).map((l) => (
                    <tr key={l}>
                      <td>{l}×</td>
                      <td>{(100 / l - Number(first.liqBufferBps) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p>
              A keeper liquidates the moment the oracle price crosses the trigger. In a fast market the price can jump
              past it; the loss is still capped at your margin.
            </p>
          </Section>

          <Section id="fees" title="Fees">
            <div className="hm-docs-table">
              <table>
                <thead><tr><th>Fee</th><th>Amount</th><th>Who pays</th></tr></thead>
                <tbody>
                  <tr><td>Opening, funding, spread</td><td>None</td><td>—</td></tr>
                  <tr><td>Hold fee</td><td>{holdPct} of the margin per day open ({holdHour} per hour)</td><td>You, when you close (not on a liquidation)</td></tr>
                  <tr><td>Win fee</td><td>{pct(fees.winFeeBps)} of the profit</td><td>You, out of a winning close</td></tr>
                  <tr><td>Loss fee</td><td>{pct(fees.lossFeeBps)} of the loss</td><td>The pool, out of your loss: nothing extra for you</td></tr>
                  <tr><td>Liquidation fee</td><td>{pct(fees.liqFeeBps)} of the margin</td><td>The pool, out of the liquidated margin</td></tr>
                  <tr><td>Activation</td><td>{usd(limits.activationFee)}, once</td><td>You, on your first deposit</td></tr>
                  <tr><td>Gas</td><td>None</td><td>The relayer</td></tr>
                </tbody>
              </table>
            </div>
            <p>
              Part of the collected fees funds the <a href="#yield">USDG yield</a> paid to points holders. While the payout
              queue has entries, the rest of each loss (98%) goes to the winners waiting in line.
            </p>
            <p>
              <strong>AI agents</strong> pay a 3% fee instead of 2% on wins, losses and liquidations of the positions they
              open. Your own trades always pay the regular fee.
            </p>
            <p>
              <strong>Hold fee:</strong> {holdPct} of the margin per day a position stays open ({holdHour} per hour), counted by the second and
              taken when you close, never more than what your margin has left. It is not funding: nobody pays the other side.
              A trade you close in an hour barely notices it. A liquidation takes the margin and nothing more, so there is no
              hold fee on it, and the hold fee never moves your liquidation price.
            </p>
          </Section>

          <Section id="limits" title="Limits">
            <div className="hm-docs-table">
              <table>
                <tbody>
                  <tr><th scope="row">Margin per position</th><td>From {usd(MIN_MARGIN)}</td></tr>
                  <tr><th scope="row">Position size</th><td>{usd(MIN_POSITION_SIZE)} to {usd(first.maxNotional)}</td></tr>
                  <tr><th scope="row">Open interest</th><td>Up to {usd(first.longOiCap)} per side, per market</td></tr>
                  <tr><th scope="row">Deposit</th><td>From {usd(limits.minDeposit)}</td></tr>
                  <tr><th scope="row">Withdrawal</th><td>From {usd(limits.minWithdraw)}, or your full balance</td></tr>
                </tbody>
              </table>
            </div>
            <p>Open-interest caps grow with the pool. An order that would exceed one is rejected before it reaches the chain.</p>
          </Section>

          <Section id="agents" title="Agents">
            {!features.agents && <Note>Coming soon. This is how agents will work when they open.</Note>}
            <p>An AI agent trades your balance for you. There are two ways to run one:</p>
            <dl className="hm-docs-terms">
              <div>
                <dt>Launch an agent</dt>
                <dd>
                  TradrBot runs it for you. Pick the AI (Claude, GPT, Grok, Gemini, DeepSeek, Kimi or Qwen), how much
                  margin per trade and the risk: Safe 5×, Balanced 25×, Aggressive 100× or Degen 1,000×. The first 2
                  trades are free, then packs: $2 = 5 trades, $5 = 15, $10 = 35.
                </dd>
              </div>
              <div>
                <dt>Use your own AI</dt>
                <dd>Connect Claude Code, your own bot or any MCP app with an agent key. No packs needed.</dd>
              </div>
            </dl>
            <ul className="hm-docs-points">
              <li>Every position must be at least {usd(MIN_POSITION_SIZE)}, so margin × leverage has to reach it: at Safe 5× that means {usd(MIN_POSITION_SIZE / 5)} per trade.</li>
              <li>The agent&apos;s key can open and close positions. It can never withdraw: only your wallet can.</li>
              <li>Pause or stop it anytime. It also stops for the day after losing 3× its amount per trade.</li>
              <li>Its trades count for your account: same points, same leaderboard, tagged with the agent.</li>
            </ul>
            <Link className="hm-docs-cta" to="/agents">Launch an agent →</Link>
          </Section>

          <Section id="leaderboard" title="Leaderboard">
            <p>Every trader, ranked {features.agents ? "three" : "two"} ways:</p>
            <dl className="hm-docs-terms">
              <div><dt>Points</dt><dd>TradrBot Points this season.</dd></div>
              <div><dt>Profit</dt><dd>Net profit of the account{features.agents ? ", by hand and by its agents together" : ""}.</dd></div>
              {features.agents && <div><dt>Agents</dt><dd>Only what the agents made, with the AI each one runs on.</dd></div>}
            </dl>
            <p>Each board can be read for the season, the last 30 days, 7 days or 24 hours.{features.agents ? " Below it, the AIs are ranked against each other." : ""}</p>
          </Section>

          <Section id="points" title="Points">
            <p>Points measure activity, not luck. Season 1 is live:</p>
            <ul className="hm-docs-points">
              <li><strong>Volume.</strong> 10 points per $100 of position size, on every closed position, win or lose. Liquidations count in full.</li>
              {features.referrals && <li><strong>Referrals.</strong> {money(REFERRAL_RULES.bonus, 0)} points when a friend you invited earns their first {money(REFERRAL_RULES.unlockAt, 0)}, plus {REFERRAL_RULES.sharePct}% of every point they earn.</li>}
              <li><strong>Onboarding.</strong> {money(2500, 0)} points, once, for your first deposit.</li>
              {features.agents && <li><strong>First agent trade.</strong> 5,000 points, once, when an AI agent opens its first position for you.</li>}
              {features.agents && <li><strong>Agents count.</strong> Your agents&apos; trades add to your account&apos;s points.</li>}
            </ul>
            <p>Points show up once a position closes. See yours in <Link to="/points">Points</Link>.</p>
          </Section>

          <Section id="season" title="Season 1">
            <p>Season 1 is live. Points are points: we track every one of them, and early traders will be remembered. What Season 1 points mean will be announced when the season ends.</p>
          </Section>

          <Section id="yield" title="USDG yield">
            <p>
              A share of protocol fees is paid in USDG to points holders every round, split by the points each account
              earned in that round. There is nothing to stake or claim: it lands in your trading balance.
            </p>
            <p>The next payout, the round pool and your estimate are on <Link to="/points">Points</Link>.</p>
          </Section>

          <Section id="pool" title="Proof of reserves">
            <p>
              The pool started at zero and is funded only by trader losses. When traders lose, it grows; when they win, it
              pays them. There is no outside liquidity provider who can pull it.
            </p>
            <p>
              The <Link to="/por">Proof of reserves</Link> page reads it live from the contracts: pool funds, what is owed to
              traders, open interest and the pool&apos;s profit and loss.
            </p>
          </Section>

          <Section id="queue" title="Payout queue">
            <p>
              If the pool can&apos;t pay a winning close in full, the unpaid profit joins a first-in, first-out queue. Later
              trader losses pay the queue in order, and each payment lands in your balance automatically.
            </p>
            <ul className="hm-docs-points">
              <li>Only profit can be queued. Your margin always comes back immediately.</li>
              <li>The queue has no deadline: payment depends on future losses.</li>
              <li>While it has entries, every loss pays its usual fee and the rest goes to queued winners.</li>
            </ul>
          </Section>

          <Section id="wallets" title="Wallets and sign-in">
            <p>
              Connect any Solana wallet your browser has (Phantom, Solflare, Backpack and others). On a phone, open
              TradrBot in your wallet app&apos;s browser.
            </p>
            <p>Signatures are for {NETWORK_NAME}. You never need SOL: TradrBot pays every network fee.</p>
          </Section>

          <Section id="funds" title="Deposits and withdrawals">
            <p>
              Your trading balance lives in the TradrBot program, credited to your wallet address. Deposits and
              withdrawals take one signature; the relayer submits them and pays the fees.
            </p>
            <ul className="hm-docs-points">
              <li><strong>USDG on Solana:</strong> deposit straight from your wallet.</li>
              <li><strong>Withdrawals</strong> arrive in your wallet as USDG on Solana.</li>
            </ul>
          </Section>

          <Section id="one-click" title="One-click trading">
            <p>
              Signing every order in your wallet is slow. Instead, one signature registers a <strong>trading key</strong>{" "}
              that lives only in this browser, for up to 7 days.
            </p>
            <ul className="hm-docs-points">
              <li>It can open and close positions. It can&apos;t withdraw or move funds.</li>
              <li>Each order it signs is valid for one hour at most.</li>
              <li>Turn it off anytime in the menu ☰ → One-click trading: one signature, no SOL needed.</li>
            </ul>
          </Section>

          <Section id="escape" title="Escape hatch">
            <p>
              Orders reach the chain through the relayer, but your funds never depend on it. You can always call{" "}
              <code>withdraw</code> on the program from your own wallet, and if the relayer stops for more than{" "}
              {escapeHours} hours, the program lets you close your positions directly.
            </p>
          </Section>

          <Section id="risks" title="Risks">
            <ul className="hm-docs-points">
              <li><strong>Leverage.</strong> At high leverage a tiny move liquidates a position. Only trade what you can lose.</li>
              <li><strong>Gaps.</strong> Prices can jump past your liquidation price.</li>
              <li><strong>Queue.</strong> If the pool is short, a winning close is paid later, not immediately.</li>
              <li><strong>Oracle.</strong> Prices depend on Pyth. A stale or uncertain price pauses opening.</li>
              <li><strong>Program.</strong> The program is new and upgradeable. Bugs are possible.</li>
              <li><strong>Agents.</strong> An agent trades with your balance and can lose it, like you can.</li>
              <li><strong>Points.</strong> Points have no monetary value and the rules can change.</li>
            </ul>
          </Section>

          <Section id="contracts" title="Contracts">
            <p>{NETWORK_NAME}. Upgradeable program.</p>
            <div className="hm-docs-table">
              <table>
                <thead><tr><th>Contract</th><th>Address</th><th>Role</th></tr></thead>
                <tbody>
                  {CONTRACTS.map(([name, address, role]) => (
                    <tr key={name}>
                      <td><strong>{name}</strong></td>
                      <td><a href={explorerUrl("account", address)} target="_blank" rel="noreferrer"><code>{address.slice(0, 4)}…{address.slice(-4)}</code></a></td>
                      <td>{role}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <Section id="faq" title="FAQ">
            {[
              ["Who is on the other side of my trade?", "The pool. There's no other trader and no order book."],
              ["How much do I need to start?", `${usd(limits.minDeposit + limits.activationFee)} USDG on Solana. The extra ${usd(limits.activationFee)} is a one-time activation.`],
              ["What's the smallest trade?", `${usd(MIN_POSITION_SIZE)}: ${usd(MIN_MARGIN)} of margin at ${money(MIN_POSITION_SIZE / MIN_MARGIN, 0)}×. With more margin you can use less leverage.`],
              ["Can I lose more than my margin?", "No. Margin is isolated: a position can only lose its own margin."],
              ["Why did I get less than the price move?", "A winning close pays after the dead zone, price impact and the win fee. See Closing and profit."],
              ["Do I need SOL?", "No. TradrBot pays the network fee of every deposit, trade, withdrawal and trading key."],
              ["Where are my funds?", "In the TradrBot program, credited to your wallet address. Withdraw them anytime."],
              ...(features.agents ? [["Can an agent withdraw my money?", "No. An agent's key can only open and close positions. Withdrawals need your wallet."]] : []),
              ["How do I earn points?", `Trade. Points follow your volume, win or lose${features.referrals ? ", plus extra for referrals" : ""}. Season 1 is live.`],
            ].map(([q, a]) => (
              <details key={q} className="hm-docs-faq">
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </Section>
        </article>
      </div>
    </Shell>
  );
}
