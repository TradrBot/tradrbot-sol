# TradrBot · Frontend V3 / DREAM.EXE

Complete DREAM.EXE frontend from the 8018 iteration, on `main` and `frontend-v3`.

React 19, TanStack Router, Vite 8 and Tailwind CSS 3. Requires Node >=22.12 and Bun.

## Development

```sh
bun install --frozen-lockfile
bun run dev
```

Local: http://localhost:8018. The server uses a strict port; reuse an existing 8018 server or stop it before starting another checkout.

```sh
bun run check  # strict lint, unit tests (vitest) and production build
```

## Design and motion

White glass terminal with Trade, Portfolio, House, Token and Leaderboard. The landing uses a mouse-steered point vortex, floating transparent landscape mirrors and bubbles, lowercase Figtree branding, textured 1000x lettering, a broad ripple field and an animated trading preview.

Motion runs by default. `?motion=system` follows the device preference, `?motion=reduced` pauses decorative motion, and `?motion=full` enables it explicitly. Touch input does not activate pointer gravity. Decorative animation pauses when hidden or outside the viewport.

## Protocol integration

The terminal reads live prices, protocol configuration, indexed accounts, positions, history, markets, statistics and leaderboards from the TradrBot services. The chain is Solana: wallets connect through the Wallet Standard (Phantom, Solflare, Backpack), and every instruction is built with the Codama client generated from the program's IDL (`../clients/js`, aliased as `@tradrbot/solana-client`). The app builds each transaction with the relayer as fee payer, signs it with the wallet (deposit, withdraw, register/revoke a trading key) or with a browser-generated session key (open, close), and posts it to the relayer's `/tx`. Users never need SOL.

Copy `.env.example` to `.env.local` and set the cluster, RPC and service URLs.

The landing preview and explicitly labeled sample rows remain illustrative. Markets whose relayer configuration reports `listed: false` stay visible but disabled; the frontend enables them automatically after the protocol lists them.

The order ticket requires at least 10 USDG margin and a 1,000 USDG position. Leverage starts at 10× and advances in 10× steps; with 10 USDG margin, 100× reaches the minimum position. Stricter market limits from `/config` still apply. These are frontend checks; the protocol's onchain limits must be aligned separately before listing markets.

## Deployment


The existing Vercel project was published through the CLI. A Git push alone does not deploy it. SPA rewrites and build settings are in `vercel.json`. Font licenses are included under `public/fonts/`.
