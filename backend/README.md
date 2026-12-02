# TradrBot Solana backend

One TypeScript package (Node 24, ESM, `@solana/kit` 5), one service per process chosen with `SERVICE`. Every
instruction and account goes through the Codama client in `../clients/js` (linked), events are decoded from the IDL
in `../target/idl`.

| `SERVICE` | What it does | Port |
|---|---|---|
| `prices` | Pyth Hermes stream → websocket + `/prices`, `/history`, `/health` (same messages as the EVM service) | 8090 |
| `relayer` | `GET /config`, `POST /tx` (policy-checked co-signing), `POST /faucet` (not mainnet), heartbeat | 8091 |
| `keepers` | liquidator, harvester, market-risk sizing, points-rewards rounds, NFT minter; `/health` | 8092 |
| `indexer` | program events → Postgres, and the app's REST API (`/api/*`, `/status`, `/health`) | 8096 |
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

## Relayer policy (`src/relayer/policy.ts`)

The relayer is the fee payer of transactions built by untrusted clients, and its signature covers the whole message.
It co-signs only if, without any RPC:

- ≤ 1232 bytes, legacy or v0 **without lookup tables**, recent blockhash (no durable nonce);
- fee payer = relayer, 2–3 signers, every non-relayer signature present and valid (ed25519 over the message);
- instructions: ComputeBudget unit limit ≤ 400k and price ≤ 50k µlamports (each at most once); create-ATA-idempotent
  for the collateral mint **paid by its owner**; and this program's `deposit`, `withdraw`, `register_session`,
  `revoke_session`, `revoke_all_sessions`, `open_position`, `close_position`, `create_user_account` (≤ 2 per tx, one
  trade). Anything else, including admin instructions and any other program, is refused;
- the relayer appears only in its designed slots: `executor` of open/close (required), `payer` of
  deposit/register_session, `rent_payer` (a refund) of close/revoke_session. Never user, authority, token owner, ATA
  payer, `create_user_account` payer or a remaining account;
- config, mint, vault, token and system programs are the expected ones; trades use the market's canonical price
  account; no extra accounts except close's two queue slots (writable, non-signer).

Then it simulates (signatures verified). For trades, the price account is refreshed only if that first simulation
passes or fails on the price alone (so a bad request never makes the relayer pay a Pyth post): up to
`max(signed_at, market.last_publish_time, freshest Hermes print)`. The second simulation's inner instructions are
audited: System create-account/transfers out of the relayer must total ≤ the rent of what those instructions may
create (user account, session, position, two queue slots); any other System instruction touching the relayer is
refused. Rate limits: per IP before decoding, per verified signer and per wallet after, and a daily budget of session
registrations per wallet. Errors: `{ status: "rejected", code, message }` with the Anchor error name as `code`.
Success: `{ signature, status, positionId?, price? }` (`price`: entry of an open, exit of a close, WAD).

## Indexer

Signatures from `getSignaturesForAddress` (backfill and live are the same loop; `logsSubscribe` only wakes it),
transactions at `confirmed`, events decoded only while the program itself is executing (the invoke stack is tracked,
so CPI'd programs can't forge them), each transaction applied atomically with the cursor. Drop the schema to rebuild;
`referral` is the only off-chain table. Points: `src/indexer/points.ts` (volume, onboarding, first agent trade,
referrals, liquidation pool 500/250/100 pts per $ up to $1M of liquidated margin).

## Tests

`pnpm test`: relayer policy (accepted shapes and adversarial cases), the spend audit, points and liquidation-pool math,
reward shares, the liquidator's decision, keeper decisions, the math port, event decoding (stack tracking, IDL field
check) and error naming.
