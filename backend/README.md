# TradrBot Solana backend

One TypeScript package (Node 24, ESM, `@solana/kit` 5), one service per process chosen with `SERVICE`. Every
instruction and account goes through the Codama client in `../clients/js` (linked), events are decoded from the IDL
in `../target/idl`.

| `SERVICE` | What it does | Port |
|---|---|---|
| `prices` | Pyth Hermes stream → websocket + `/prices`, `/history`, `/health` (same messages as the EVM service) | 8090 |
| `relayer` | `GET /config`, `POST /tx` (policy-checked co-signing), `POST /faucet` (not mainnet), heartbeat | 8091 |
| `keepers` | liquidator, harvester, stale-session sweeper, market-risk sizing, points-rewards rounds, NFT minter; `/health` | 8092 |
| `indexer` | program events → Postgres, the app's REST API, agent registrar and hosted-agent runner | 8096 |
| `nft-collection` | one-off: creates the bots' Metaplex Core collection (soulbound) | – |
| `setup-localnet` | one-off, localnet only: test USDG mint + program `initialize` | – |

```sh
pnpm install
cp .env.example .env      # fill in keypair paths, RPC, DATABASE_URL
pnpm test && pnpm typecheck
pnpm relayer              # = SERVICE=relayer pnpm start
```

## Localnet

```sh
solana-keygen new -o admin.json; solana-keygen new -o relayer.json   # keeper/faucet can reuse admin.json
solana-test-validator --reset --upgradeable-program GjUSGTPd7JG7pQ7iDWZuzkXNWTsSoLQ8NUpLeoB5iNGh \
  ../target/deploy/tradrbot_solana.so $(solana-keygen pubkey admin.json)
CLUSTER=localnet ADMIN_KEYPAIR=admin.json RELAYER_KEYPAIR=relayer.json KEEPER_KEYPAIR=admin.json \
  FAUCET_KEYPAIR=admin.json SERVICE=setup-localnet pnpm start      # prints FAUCET_MINT=…
createdb tradrbot
pnpm indexer & pnpm relayer & pnpm keepers & pnpm prices
```

Deposits, withdrawals and sessions work end to end on localnet. Markets need Pyth `PriceUpdateV2` accounts owned by
the Pyth receiver, which a bare validator doesn't have: trade against devnet (or clone the Pyth receiver, push-oracle
and Wormhole programs into the validator). The NFT minter needs the Metaplex Core program (devnet has it).

## Devnet

Same env with `CLUSTER=devnet`, a devnet RPC, the program deployed and initialized there, and a Token-2022 test USDG
mint whose authority is `FAUCET_KEYPAIR` (the program's collateral mint on devnet). Markets are listed by the admin
with the Pyth feed ids in `src/shared/config.ts`; the canonical price account of each market is the push-oracle feed
account for `PYTH_SHARD_ID` (`GET /config` → `markets[].priceAccount`).

## Relayer policy (`src/relayer/policy.ts`, `relay.ts`, `guards.ts`)

The relayer is the fee payer of transactions built by untrusted clients, and its signature covers the whole message.
Without any RPC (`policy.ts`), it accepts only:

- ≤ 1232 bytes, legacy or v0 **without lookup tables**, recent blockhash (no durable nonce);
- fee payer = relayer, 2–3 signers, every non-relayer signature present and valid (ed25519 over the message);
- instructions: ComputeBudget (unit limit **required** ≤ 400k, price ≤ 50k µlamports, each once, worst-case fee ≤
  `RELAYER_MAX_FEE_LAMPORTS`); create-ATA-idempotent for the collateral mint **paid by its owner**; and this program's
  `deposit`, `withdraw`, `register_session`, `revoke_session`, `open_position`, `close_position`, `create_user_account`
  (≤ 2 per tx, one trade). Never `revoke_all_sessions` (users pay it), admin instructions or any other program;
- a wallet instruction's `user` must be a verified signer;
- the relayer appears only in its designed slots: `executor` of open/close (required), `payer` of
  deposit/register_session, `rent_payer` (a refund) of close/revoke_session; nowhere else, remaining accounts included;
- config, event authority + program (emit_cpi), mint, vault, token and system programs are the expected ones; trades
  use the market's canonical price account; no extra accounts except close's two queue slots.

Then (`relay.ts`): admit the signing wallets (rate limits; **activated** unless it's a deposit; a daily lamport budget
per wallet and a global one, charged with the worst-case fee; at most `RELAYER_MAX_LIVE_SESSIONS` live relayer-funded
sessions and a daily cap on registrations) → simulate **unsigned** → for a trade that passes or fails only on the price:
admit its wallet (a session key's `user` only now), check it **would fill at the freshest Hermes print** (price limit,
OI caps, liquidation trigger — `guards.ts`), post the price (up to `max(signed_at, market.last_publish_time, freshest
print)`), simulate again; a wallet whose posts keep ending in rejections loses its post budget → audit the inner
instructions: System create-account/transfers out of the relayer ≤ the rent of what those instructions may create, any
other System instruction on the relayer refused → **only then sign**, send, confirm. Errors: `{ status: "rejected",
code, message }` with the Anchor error name. Success: `{ signature, status, positionId?, price? }`.

## Indexer

Signatures from `getSignaturesForAddress` (backfill and live are the same loop; `logsSubscribe` only wakes it),
transactions at `confirmed`. Events are the program's `emit_cpi!` inner instructions: only those to this program whose
first account is its event authority (which only the program can sign). Each transaction is applied atomically with the
cursor and a `processed_tx` row (a lost cursor re-walks history without double counting); one whose events can't be
applied goes to `skipped_tx` with an alert and is never retried forever. Chain tables live in `DATABASE_SCHEMA` (drop to
re-index); what the API writes (profiles, referrals, agents, hosted agents, switches, credits) in `<schema>_offchain`.

API: everything the app calls — account, positions, preview, history, markets, stats, config, activity, leaderboard
(v1 and v2: positions, accounts, models), feeds (`/api/pnl`, `/api/volume`, `/api/house`, `/api/stats/history`), points
(window, user, liquidation pool), referrals, profiles, features, admin, agents, hosted-agent runner, NFT. Signed messages
are Solana `signMessage` (ed25519 over UTF-8, base58 signature) with the app's exact texts (`src/indexer/messages.ts`).
Points: `src/indexer/points.ts`. The weekly USDG round counts **volume points only**; season totals add onboarding,
first agent trade, referrals and the liquidation pool (500/250/100 pts per $ up to $1M of liquidated margin).

Hosted agents (`src/indexer/runner`): the backend makes a session key (kept AES-GCM encrypted with `AGENT_SECRET`), the
wallet registers it on-chain, and the agent's model (OpenRouter) decides; every trade is a transaction signed by that
session key and sent through `POST /tx` like any client's. The registrar (`AGENT_REGISTRAR_KEYPAIR`) marks agent keys
with `set_agent_key` (re-checked every 10 minutes: a renewed session comes back unmarked).

## Tests

`pnpm test`: relayer policy (accepted shapes and adversarial cases), the spend audit, the relayer guards (would-fill,
budgets), points and liquidation-pool math, reward shares, the liquidator's and keepers' decisions, stale sessions, the
math port, event decoding from inner instructions (forgery cases, IDL field check), error naming, the signed messages
(texts byte for byte, ed25519 verification, expiry) and the hosted agent's trade path (built by the trader, accepted by
the policy).
