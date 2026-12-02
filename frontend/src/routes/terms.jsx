import { Shell } from "@/components/product/ProductUI";

// Terms of Use and Privacy. Written for how TradrBot actually works (house pool, relayer, session keys, agents, Safe
// admin powers, escape hatch); keep it in step with the product. Bump UPDATED on every material change.
export const TERMS_UPDATED = "November 30, 2026";
const CONTACT = "its_tradr_bot@protonmail.com";

const NAV = [
  ["Terms", [["acceptance", "Acceptance"], ["eligibility", "Eligibility"], ["interface", "The Interface"], ["trading", "Trading"], ["pool", "The pool"], ["keys", "Keys and relayer"], ["agents", "AI agents"], ["admin", "Admin powers"], ["points", "Points and rewards"], ["nft", "TradrBot NFT"], ["conduct", "Prohibited conduct"], ["risks", "Risks"]]],
  ["Legal", [["fees", "Fees and taxes"], ["ip", "Intellectual property"], ["warranties", "No warranties"], ["liability", "Limitation of liability"], ["indemnity", "Indemnity"], ["disputes", "Disputes"], ["changes", "Changes and termination"], ["general", "General"], ["privacy", "Privacy"], ["contact", "Contact"]]],
];

function Section({ id, title, children }) {
  return (
    <section id={id} className="hm-docs-section">
      <h2><a href={`#${id}`}>{title}</a></h2>
      {children}
    </section>
  );
}

export default function Terms() {
  return (
    <Shell>
      <div className="hm-docs">
        <nav className="hm-docs-nav" aria-label="Terms">
          {NAV.map(([group, items]) => (
            <div key={group}>
              <strong>{group}</strong>
              {items.map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
            </div>
          ))}
        </nav>
        <article className="hm-docs-body">
          <header className="hm-docs-hero">
            <span>Last updated {TERMS_UPDATED}</span>
            <h1>Terms of Use</h1>
            <p>
              These terms govern your use of tradrbot.com, its apps, API and agent tools (the &quot;Interface&quot;), operated by
              the TradrBot team (&quot;TradrBot&quot;, &quot;we&quot;, &quot;us&quot;). Please read them: they include a waiver of class
              actions and an agreement to resolve disputes by arbitration.
            </p>
          </header>

          <Section id="acceptance" title="1. Acceptance">
            <p>By connecting a wallet, signing any message or transaction through the Interface, or otherwise using it, you agree to these Terms and to the Privacy section below. If you do not agree, do not use the Interface.</p>
          </Section>

          <Section id="eligibility" title="2. Eligibility and restricted regions">
            <p>You may use the Interface only if you are at least 18 years old, have full legal capacity, and are not a Restricted Person. A Restricted Person is anyone who:</p>
            <ul className="hm-docs-points">
              <li>is a resident, citizen or national of, located in, or incorporated in the <strong>United States</strong> (or is a &quot;U.S. person&quot;), <strong>Canada</strong> or the <strong>United Kingdom</strong>;</li>
              <li>is located in, or a resident of, Cuba, Iran, North Korea, Syria, Russia, Belarus, Myanmar, or the Crimea, Donetsk, Luhansk, Zaporizhzhia or Kherson regions, or any other country or region subject to comprehensive sanctions;</li>
              <li>is listed on, or owned or controlled by anyone listed on, any sanctions list of the United Nations, the United States (including OFAC&apos;s SDN list), the European Union or the United Kingdom; or</li>
              <li>is in any place where using the Interface or trading perpetual contracts is unlawful for them.</li>
            </ul>
            <p>You must not use a VPN, proxy or any other method to hide your location or get around these restrictions. We may block access by IP address, wallet or any other signal, and refuse service to anyone, at our discretion. You are responsible for complying with the laws that apply to you.</p>
          </Section>

          <Section id="interface" title="3. The Interface and the protocol">
            <p>The Interface is a website and set of tools for interacting with the TradrBot program on Solana (the &quot;Protocol&quot;). The Interface is <strong>non-custodial</strong>: we never hold your private keys and cannot move your wallet&apos;s funds. Funds you deposit are held by the Protocol&apos;s smart contracts, not by us.</p>
            <p>We are not a broker, dealer, exchange, investment adviser, fiduciary or custodian, and we are not licensed or registered with any regulator. Nothing in the Interface is investment, financial, legal or tax advice. You make your own decisions.</p>
          </Section>

          <Section id="trading" title="4. Trading">
            <ul className="hm-docs-points">
              <li><strong>Perpetual contracts.</strong> You can open leveraged long or short positions on supported markets (currently BTC and ETH). Positions are synthetic: you never own the underlying asset.</li>
              <li><strong>Prices.</strong> Opens, closes and liquidations settle at prices from the Pyth oracle network, with a confidence check. We do not guarantee that any price is accurate or available.</li>
              <li><strong>Leverage and liquidation.</strong> At high leverage (up to 1000×) a very small price move can liquidate your position and you lose its whole margin. Prices can move past your liquidation price before it executes.</li>
              <li><strong>Final.</strong> Executed trades are on-chain and cannot be reversed by us.</li>
              <li><strong>Collateral.</strong> All collateral is USDG, a stablecoin issued by a third party. We do not control it.</li>
            </ul>
          </Section>

          <Section id="pool" title="5. The pool is your counterparty">
            <p>Every trade is taken by a single house pool. Your profits are paid from that pool and your losses go to it. This means:</p>
            <ul className="hm-docs-points">
              <li>profits are only payable while the pool can pay them. If it cannot, a winning close is placed in a first-in, first-out <strong>queue</strong> and paid as the pool recovers, which may take a long time or, in extreme cases, not happen in full;</li>
              <li>open interest, position size and leverage are capped to protect the pool, and caps can change;</li>
              <li>the pool&apos;s interests are opposite to yours on every trade.</li>
            </ul>
          </Section>

          <Section id="keys" title="6. Session keys, relayer and escape hatch">
            <ul className="hm-docs-points">
              <li><strong>Session keys.</strong> One-click trading creates a session key in your browser and registers it with your wallet&apos;s signature. It can open and close positions for you until it expires or you revoke it, but it cannot withdraw. It is stored in your browser; anyone with access to your device may be able to use it. You are responsible for every action signed with it.</li>
              <li><strong>Relayer.</strong> Our relayer submits your signed orders and pays the gas. It may be slow, unavailable, or fail to submit an order, and we do not guarantee execution at any time or price.</li>
              <li><strong>Escape hatch.</strong> If the relayer is inactive for 24 hours, the Protocol lets you close your positions directly on-chain. This may require gas, technical skill and time.</li>
            </ul>
          </Section>

          <Section id="agents" title="7. AI agents">
            <p>You may let an AI agent trade for you, either one you run yourself with an agent key, or one hosted by us that uses third-party AI models. By enabling an agent:</p>
            <ul className="hm-docs-points">
              <li>you authorize it to open and close positions with your balance, and every action it takes is <strong>your</strong> action;</li>
              <li>you accept that AI models can be wrong, act unexpectedly, misread data, or be manipulated (for example through prompt injection), and can lose your whole balance;</li>
              <li>for hosted agents, we keep the agent key encrypted on our servers and send market data and your instructions to the third-party model provider;</li>
              <li>limits you set (margin, leverage, daily loss) are best-effort, not guarantees;</li>
              <li>we do not endorse any agent or model and may rate-limit, pause or revoke any agent at any time.</li>
            </ul>
          </Section>

          <Section id="admin" title="8. Admin powers and upgrades">
            <p>The Protocol&apos;s contracts are owned by a multisig controlled by the TradrBot team. The owners can pause trading, list or retire markets, change fees, leverage, caps and other parameters, and <strong>upgrade the contracts</strong>. Changes may affect open positions and are not always announced in advance. The escape hatch above does not depend on us.</p>
          </Section>

          <Section id="points" title="9. Points and rewards">
            <ul className="hm-docs-points">
              <li><strong>Points have no monetary value.</strong> TradrBot Points (for trading, referrals, posts on X and other activities) are not money, securities or property, cannot be sold or transferred, and are not a promise of anything.</li>
              <li>We may change how points are earned, counted or used, reset or remove them, or end any program, at any time, including retroactively.</li>
              <li><strong>USDG rounds</strong> paid from fees to points holders are discretionary: their size, frequency and existence can change or stop at any time.</li>
              <li>We may disqualify any account, withhold or reverse points and rewards, for sybil activity, self-referral, wash trading, fake or bought engagement, bots, or anything we consider abuse. Our decision is final.</li>
              <li>Posting on X is subject to X&apos;s own rules; posts must stay public to count.</li>
            </ul>
          </Section>

          <Section id="nft" title="10. TradrBot NFT">
            <p>A TradrBot NFT avatar may be minted to your wallet for free after your first deposit. It is a collectible with no monetary value and is not an investment. It gives no right to profits, revenue, governance or any future benefit. It is currently non-transferable, and we may change that. We keep all rights to the artwork; you may display your own avatar for personal, non-commercial use.</p>
          </Section>

          <Section id="conduct" title="11. Prohibited conduct">
            <p>You must not:</p>
            <ul className="hm-docs-points">
              <li>break any law, or use the Interface for money laundering, terrorism financing, sanctions evasion or fraud;</li>
              <li>manipulate markets or prices, including wash trading, spoofing, or trading on oracle latency or stale prices;</li>
              <li>exploit bugs, errors or unintended behavior of the Interface or Protocol, or manipulate leverage or liquidation mechanics;</li>
              <li>create multiple accounts or wallets to farm points or rewards, or refer yourself;</li>
              <li>attack, overload, scrape at abusive rates, or interfere with the Interface, relayer or APIs;</li>
              <li>impersonate anyone, or infringe anyone&apos;s rights.</li>
            </ul>
            <p>If we believe you broke these rules we may block your access, reverse points and rewards, and refuse to relay your orders. Where the Protocol allows it, profits obtained through prohibited conduct may be withheld.</p>
          </Section>

          <Section id="risks" title="12. Risks you accept">
            <ul className="hm-docs-points">
              <li><strong>Total loss.</strong> Leveraged trading is extremely risky. You can lose all the funds you deposit. Only trade what you can afford to lose.</li>
              <li><strong>Smart contracts.</strong> The contracts are new and upgradeable. Bugs, exploits or bad upgrades can cause losses.</li>
              <li><strong>Oracle.</strong> Pyth prices can be wrong, delayed or unavailable.</li>
              <li><strong>Chain.</strong> Solana can halt, slow down or drop transactions under load, and bridges can be slow or fail.</li>
              <li><strong>Stablecoin.</strong> USDG can lose its peg, or be frozen or blacklisted by its issuer.</li>
              <li><strong>Queue.</strong> Profits may be delayed or not paid in full if the pool cannot pay.</li>
              <li><strong>Third parties.</strong> Wallets, bridges, swap venues, AI model providers and other third-party services are outside our control.</li>
              <li><strong>Regulation.</strong> Laws may change and may restrict or end the Interface or your ability to use it.</li>
            </ul>
          </Section>

          <Section id="fees" title="13. Fees and taxes">
            <p>Fees are shown in the Interface and in the Docs, and may change. They currently include a share of profit or loss on close, a liquidation fee, a hold fee while a position is open, and a one-time activation fee on your first deposit. You are solely responsible for any taxes on your trading, rewards and other activity.</p>
          </Section>

          <Section id="ip" title="14. Intellectual property">
            <p>The Interface, the TradrBot name, logo, mascot and artwork belong to us. We grant you a limited, revocable, non-transferable license to use the Interface under these Terms. Any feedback you give us may be used freely.</p>
          </Section>

          <Section id="warranties" title="15. No warranties">
            <p>The Interface and Protocol are provided <strong>&quot;as is&quot; and &quot;as available&quot;</strong>, without warranties of any kind, express or implied, including that they will be secure, uninterrupted, accurate or error-free, to the fullest extent allowed by law.</p>
          </Section>

          <Section id="liability" title="16. Limitation of liability">
            <p>To the fullest extent allowed by law, we and our contributors are not liable for any indirect, incidental, special, consequential or punitive damages, or for any loss of profits, funds, data or opportunity, arising from your use of the Interface or Protocol, including losses from trading, liquidations, oracle or chain failures, hacks, agents, or the relayer. Our total liability to you for any claim is limited to <strong>US$100</strong>.</p>
          </Section>

          <Section id="indemnity" title="17. Indemnity">
            <p>You agree to defend and indemnify us and our contributors against any claims, losses and costs arising from your use of the Interface, your breach of these Terms or of any law, or any action taken with your wallet, session keys or agents.</p>
          </Section>

          <Section id="disputes" title="18. Disputes, arbitration and class action waiver">
            <p>These Terms are governed by the laws of England and Wales. Before starting any claim you must email us at {CONTACT} and give us 30 days to resolve it informally. Any dispute not resolved that way will be finally settled by confidential arbitration under the LCIA Rules, seated in London, before one arbitrator, in English. Any claim must be brought within one year of when it arose.</p>
            <p><strong>You waive any right to a jury trial and to bring or join any class, collective or representative action.</strong> Claims may only be brought individually.</p>
          </Section>

          <Section id="changes" title="19. Changes, suspension and termination">
            <p>We may change these Terms at any time by posting a new version with a new date. Continued use means you accept them; for material changes we may ask you to accept again. We may suspend or end your access to the Interface at any time. Suspension of the Interface or relayer does not affect funds held by the Protocol, which you can still reach through the escape hatch.</p>
          </Section>

          <Section id="general" title="20. General">
            <p>These Terms are the entire agreement between you and us about the Interface. If any part is unenforceable, the rest stays in force. We may assign these Terms; you may not. Our not enforcing a right is not a waiver. We are not responsible for delays or failures caused by events beyond our reasonable control. Sections that by their nature should survive termination will survive.</p>
          </Section>

          <Section id="privacy" title="21. Privacy">
            <ul className="hm-docs-points">
              <li><strong>No accounts, no KYC.</strong> We do not ask for your name, email or ID.</li>
              <li><strong>Public by nature.</strong> Your wallet address, trades, deposits and positions are on a public blockchain and shown in the Interface (leaderboard, profile).</li>
              <li><strong>What we store.</strong> Optional profile data you give us (username), referrals, links to your posts on X, agent settings and their encrypted keys, and server logs that may include your IP address, used for security, abuse prevention and geographic restrictions.</li>
              <li><strong>Your browser.</strong> Session keys and preferences are stored in your browser&apos;s local storage; clearing it removes them.</li>
              <li><strong>Third parties.</strong> Market data comes from Pyth; hosted agents send prompts to their AI model provider; wallets and RPC providers see your requests. Their own policies apply.</li>
              <li>We do not sell your data and do not use advertising trackers.</li>
            </ul>
          </Section>

          <Section id="contact" title="22. Contact">
            <p>Questions or legal notices: <a href={`mailto:${CONTACT}`}>{CONTACT}</a>. Announcements are made on <a href="https://x.com/itsTradrBot" target="_blank" rel="noopener noreferrer">X (@itsTradrBot)</a>.</p>
          </Section>
        </article>
      </div>
    </Shell>
  );
}
