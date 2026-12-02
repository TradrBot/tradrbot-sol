# TradrBot on Solana

The Solana version of TradrBot (the EVM original lives in `~/dev/tradrbot`, Robinhood Chain). Same product, same
rules, same API for the app; only the chain layer changes.

```
programs/tradrbot-solana   Anchor program: exchange, session keys, price reader (fair oracle or Pyth), payout queue, points-rewards rounds
tests/                     LiteSVM end-to-end tests against the built .so
clients/js                 Codama-generated TS client from the IDL (the only way backend and app build instructions)
backend/                   fair-oracle, relayer, prices, keepers (liquidator, harvester, heartbeat, rewards, NFT minter), indexer + API
frontend/                  the TradrBot app with Solana wallets
```

## Decisions

| Topic | EVM | Solana | Why |
|---|---|---|---|
| Trade auth | EIP-712 intent + nonce, relayer submits | The user's wallet or session key **signs the transaction**; relayer is fee payer and must co-sign (`executor`) | Native signatures replace intents; the blockhash expires the tx; `signed_at` + `intent_ttl` still bound it |
| Session keys | separate contract | `Session` PDA per (user, key) in the same program; `session_epoch` bump kills all | one program, one audit surface |
| Batching | BatchExecutor | none: one tx per trade, several liquidations per tx | Solana txs are cheap and parallel |
| Prices (fair oracle) | trusted signer in `PriceOracle` (median of 6 venues) | `post_price` writes a `SignedPrice` PDA per feed after the Ed25519 precompile checks `config.oracle_signer`'s signature over tag + program id + feed + price + conf + expo + publish_time; read like a Pyth account (same checks). Rotating the key retires its prints; clearing it leaves Pyth only | Pyth's Hermes now needs a paid plan; the fair oracle is public data anyone can recompute (`/audit`) |
| Prices (Pyth) | Pyth pull pushed per batch | Pyth `PriceUpdateV2` accounts (owner = Pyth receiver, Full verification), parsed without the SDK; feed id, age, confidence, `publish_time >= signed_at`, and **forward-only per market** (`last_publish_time`) | anyone can post a genuine print; forward-only stops picking an older favourable one (the EVM oracle only moves forward too) |
| Collateral | USDG (6 dec) | USDG Token-2022 (`2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH`); vault = config's ATA; deposits credit what actually arrived | USDG has a transfer-fee extension (0% today) the issuer can turn on |
| Rent | — | relayer pays rent for positions / queue entries / sessions and gets it back on close (`rent_payer` stored) | users never need SOL; nobody can farm the relayer's rent |
| NFT | custom ERC-721, on-chain random traits | **Metaplex Core** collection minted by the keeper, transfers frozen (soulbound) until the team unfreezes | standard, no custom program to audit |
| Points rewards | separate contract | rounds inside the program (`push_rewards` / `open_round` / `pay_rewards` / `close_round`), once per wallet per round via `rewarded_round` | no extra accounts |
| Token / tokenomics | TRADR mint on losses | **out of scope** (TGE) | |
| Upgrades / admin | UUPS + Safe | upgrade authority + `admin` handed to a Squads multisig (`propose_admin` / `accept_admin`) | |

## Relayer protocol (the app talks to these)

- `GET /config` → `{ cluster, rpcUrl, programId, relayer, collateralMint, tokenProgram, limits, markets: [{ id, symbol, feedId, priceAccount, maxLeverage, ... }] }`
- `POST /tx` `{ tx: base64 }` — a transaction **built by the app** with `feePayer = relayer`, a recent blockhash, and
  signed by the wallet (deposit, withdraw, register/revoke session) or the session key (open, close). The relayer
  accepts only a fixed allow-list (compute-budget ixs, create-ATA-idempotent, and this program's user
  instructions), checks every signer and account, refreshes the market's price account if it is older than
  `signed_at`, co-signs, sends, confirms, returns `{ signature, status, positionId? }`. Anything else is rejected
  without signing. Per-signer rate limits.
- `POST /faucet` (devnet only) — test USDG once a day per wallet.

## API (indexer)

Same paths and JSON shapes as the EVM indexer (`/api/account/:user`, `/api/positions/:user`, `/api/history/:user`,
`/api/markets`, `/api/stats`, `/api/activity`, `/api/points/:user`, `/api/leaderboard`, ...), so the app's data layer
is unchanged. Addresses are base58.

## Points: liquidation pool (new, Solana first)

On top of the regular points, liquidated margin earns bonus points from a fixed pool until $1M of margin has been
liquidated platform-wide: first $100k at 500 pts/$, $100k–$400k at 250 pts/$, $400k–$1M at 100 pts/$ (~185M points
in all). Based on margin lost (real USDG into the pool), not notional, so leverage doesn't change it. The app shows
the pool's progress and the current tier.

## Trust assumptions

- **USDG issuer (Paxos):** the mint has a permanent delegate (can move tokens out of any account, the vault
  included), a transfer-fee extension (0% today; deposits credit what arrives), and a transfer-hook slot (none
  today; if set, transfers need extra accounts and deposits/withdrawals stop until the app passes them).
- **Relayer:** picks the price account for trades within `[signed_at, now]` and can delay closes; the escape hatch
  opens after `escape_delay` of silence. Same as the EVM version.
- **Admin / upgrade authority:** only the program's upgrade authority can `initialize`; both go to a Squads multisig.

## Identity and calls (off-chain, `backend/src/indexer/identity.ts`)

Calls (KOLs / communities) bring people and get a revenue share, so the database tracks **people**, not wallets.
**One identity database for every TradrBot app** (Robinhood mainnet + testnet, Solana): schema `identity` in the
Robinhood mainnet Postgres, reached with `IDENTITY_DATABASE_URL`. `identity.ts` is the same file in both repos.

- `identity.person` — one person (Privy id and verified email when they log in with Privy).
- `identity.wallet` — every wallet of that person, Solana or EVM, with the proof that joined it: both wallets signing
  the same `linkMessage`, a Privy identity token, or an admin import.
- `identity.call` — each call: code (the link `?call=code`), share in bps, payout wallet.
- `identity.attribution` — which call brought the person, in which app. First touch, permanent: set once, for a fresh
  person (no trades in that app, no wallet on another chain), never overwritten.
- `identity.log` — every change, including a call that lost a person in a merge.

Moving (testnet → mainnet is automatic: same database, same wallet; Robinhood → Solana or wallet → email): the new
wallet is linked by signature or by the Privy login, the two people merge, and the **earlier** attribution keeps them.
Each app's admin `GET /api/admin/calls` shows, per call, people, wallets per chain, and its own chain's trades, volume
and fees: the base for the revenue share (terms still to agree).

In the app (`frontend/src/lib/calls.js`): a call link `?call=<code>` waits in the browser until sign-in. Wallet logins
sign `callMessage` (one free signature after connecting). Email/Google logins send Privy's identity token to
`POST /api/identity/privy`, which joins the email and the Privy wallets to the person and records the call with no
prompt. Privy must have "identity tokens" on, and the indexer needs `PRIVY_APP_ID`.
