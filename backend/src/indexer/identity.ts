/**
 * Identity: one person across chains, networks and logins, and the call (KOL / community) that brought them. It exists
 * so a call keeps its people when they move (testnet → mainnet, Robinhood Chain → Solana, wallet → email login):
 * revenue share is owed per person, not per wallet.
 *
 * ONE database for every TradrBot app: Robinhood (mainnet + testnet) and Solana all write the `identity` schema of the
 * same Postgres (IDENTITY_DATABASE_URL). This file is identical in both repos (tradrbot: backend/indexer/src/identity/identity.ts,
 * tradrbot-sol: backend/src/indexer/identity.ts): change one, copy it to the other.
 *
 * Rules:
 * - A wallet belongs to one person. Wallets join a person only with proof: both wallets signing `linkMessage`, a
 *   Privy identity token (same login: verified email/Google and the wallets Privy verified), or an admin import.
 * - Attribution is first touch and permanent: set once per person, never overwritten. From an app only for a fresh
 *   person: no trades in that app and no wallet on another chain (someone who already used another TradrBot app keeps
 *   what they came with).
 * - Linking wallets that already belong to different people merges them. The earlier attribution wins (or the older
 *   person); a losing attribution is kept in `identity.log`, never silently dropped.
 * Every change writes `identity.log`.
 */
import { createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";

import { getAddress, isAddress as isEvmAddress, verifyMessage as verifyEvmSignature, type Hex } from "viem";

export type Chain = "solana" | "evm";
export type WalletRef = { chain: Chain; address: string };
export type Proof = { proof: "signature" | "import" | "privy"; message?: string; signature?: string };
export type Tier = "founding" | "caller" | "partner";
export type CallPartner = { code: string; name: string; shareBps: number; payoutChain: Chain | null; payoutAddress: string | null; active: boolean; notes: string; tier?: Tier; parent?: string | null };

/**
 * What each tier of caller earns from the people they bring (Season 1), in bps:
 * trading = share of the team's half of trading fees; activation = share of the $1 activation;
 * pack(usd) = share of an AI-agent trade pack's price (bigger packs pay a bigger share). Agent trading fees: nothing.
 */
export const TIERS: Record<Tier, { trading: number; activation: number; pack: (usd: number) => number }> = {
  founding: { trading: 5_000, activation: 5_000, pack: (usd) => (usd >= 50 ? 1_000 : usd >= 10 ? 750 : 500) },
  caller: { trading: 2_500, activation: 2_500, pack: (usd) => (usd >= 50 ? 500 : usd >= 10 ? 400 : 250) },
  partner: { trading: 1_500, activation: 1_500, pack: (usd) => (usd >= 50 ? 300 : usd >= 10 ? 250 : 150) },
};
export const isTier = (t: unknown): t is Tier => t === "founding" || t === "caller" || t === "partner";

type Rows = { rows: Record<string, any>[] };
export type Query = { query: (text: string, params?: unknown[]) => Promise<Rows> };
/** Postgres (pg Pool) or PGlite behind one shape: plain queries and a transaction. */
export type IdentityDb = Query & { transaction: <T>(fn: (tx: Query) => Promise<T>) => Promise<T> };

export const CALL_CODE_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export const IDENTITY_SQL = `
CREATE SCHEMA IF NOT EXISTS identity;
CREATE TABLE IF NOT EXISTS identity.person (id UUID PRIMARY KEY, privy_id TEXT UNIQUE, email TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS identity.wallet (
  chain TEXT NOT NULL CHECK (chain IN ('solana', 'evm')), address TEXT NOT NULL, person_id UUID NOT NULL REFERENCES identity.person (id),
  proof TEXT NOT NULL CHECK (proof IN ('signature', 'import', 'privy')), message TEXT, signature TEXT,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (chain, address)
);
CREATE INDEX IF NOT EXISTS wallet_person ON identity.wallet (person_id);
CREATE TABLE IF NOT EXISTS identity.call (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, share_bps INT NOT NULL CHECK (share_bps BETWEEN 0 AND 10000),
  payout_chain TEXT CHECK (payout_chain IN ('solana', 'evm')), payout_address TEXT, active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE identity.call ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'caller';
ALTER TABLE identity.call ADD COLUMN IF NOT EXISTS parent TEXT REFERENCES identity.call (code);
CREATE TABLE IF NOT EXISTS identity.attribution (
  person_id UUID PRIMARY KEY REFERENCES identity.person (id), call_code TEXT NOT NULL REFERENCES identity.call (code),
  source TEXT NOT NULL CHECK (source IN ('signup', 'import')), app TEXT NOT NULL, chain TEXT NOT NULL, wallet TEXT NOT NULL,
  message TEXT, signature TEXT, at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attribution_call ON identity.attribution (call_code);
CREATE TABLE IF NOT EXISTS identity.log (id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), kind TEXT NOT NULL, person_id UUID, details JSONB NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS log_person ON identity.log (person_id, at);
`;

export async function migrateIdentity(db: Query) {
  for (const s of IDENTITY_SQL.split(";").map((x) => x.trim()).filter(Boolean)) await db.query(s);
}

/** Adapter for a pg Pool. */
export function pgIdentityDb(pool: { query: Query["query"]; connect: () => Promise<Query & { release: () => void }> }): IdentityDb {
  return {
    query: (t, p) => pool.query(t, p),
    async transaction(fn) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const out = await fn(c);
        await c.query("COMMIT");
        return out;
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
  };
}

export class IdentityError extends Error {
  constructor(
    readonly code: "INVALID_WALLET" | "UNKNOWN_CALL" | "CALL_INACTIVE" | "ALREADY_ATTRIBUTED" | "ALREADY_TRADING" | "OTHER_APP",
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- wallets and signatures (no chain SDK needed)

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Decode(s: string): Uint8Array | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return null;
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** Canonical form: Solana base58 as is (case-sensitive, 32 bytes), EVM checksummed. Throws on anything else. */
export function normalizeWallet(chain: unknown, address: unknown): WalletRef {
  const a = String(address ?? "").trim();
  if (chain === "solana" && a.length >= 32 && a.length <= 44 && base58Decode(a)?.length === 32) return { chain, address: a };
  if (chain === "evm" && isEvmAddress(a, { strict: false })) return { chain, address: getAddress(a) };
  throw new IdentityError("INVALID_WALLET", `Invalid ${String(chain)} wallet address.`);
}

/** Solana `signMessage`: ed25519 over the UTF-8 text, base58 signature. */
export function verifySolanaMessage(address: string, message: string, signature: unknown): boolean {
  try {
    const key = base58Decode(address);
    const sig = typeof signature === "string" && signature.length <= 100 ? base58Decode(signature) : null;
    if (key?.length !== 32 || sig?.length !== 64) return false;
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key]);
    return verifySignature(null, Buffer.from(message, "utf8"), createPublicKey({ key: spki, format: "der", type: "spki" }), sig);
  } catch {
    return false;
  }
}

/** EVM `personal_sign`. EOAs locally; pass `verify` (a viem client's verifyMessage) to accept smart wallets too. */
export async function verifyEvmMessage(address: string, message: string, signature: unknown, verify?: (a: { address: Hex; message: string; signature: Hex }) => Promise<boolean>) {
  if (!isEvmAddress(address, { strict: false }) || typeof signature !== "string" || !/^0x[0-9a-fA-F]{130,16384}$/.test(signature)) return false;
  try {
    return await (verify ?? verifyEvmSignature)({ address: address as Hex, message, signature: signature as Hex });
  } catch {
    return false;
  }
}

/** Both wallets sign this same text: they belong to one person. Valid for every app and network (it states a fact). */
export const linkMessage = (solana: string, evm: string, issuedAt: number) =>
  ["TradrBot link wallets", "These two wallets belong to the same person.", `Solana: ${solana}`, `EVM: ${evm}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`].join("\n");

/** Any number of wallets (two or more, any chains) all sign this same text: they belong to one person. */
export const linkWalletsMessage = (wallets: WalletRef[], issuedAt: number) =>
  ["TradrBot link wallets", "These wallets belong to the same person.", ...sortWallets(wallets).map((w) => `${w.chain === "evm" ? "EVM" : "Solana"}: ${w.address}`), `Issued: ${new Date(issuedAt * 1000).toISOString()}`].join("\n");

/** A wallet asks to see the other wallets of its person (only its owner may: they are not public). */
export const myWalletsMessage = (w: WalletRef, issuedAt: number) =>
  ["TradrBot: show my linked wallets", `${w.chain === "evm" ? "EVM" : "Solana"}: ${w.address}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`].join("\n");

// ---------------------------------------------------------------- writes

/** One transaction; retried once when a concurrent request created the same wallet or person first (unique key). */
async function inTx<T>(db: IdentityDb, fn: (tx: Query) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(fn);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") return db.transaction(fn);
    throw e;
  }
}

const log = (tx: Query, kind: string, personId: string | null, details: Record<string, unknown>) =>
  tx.query(`INSERT INTO identity.log (kind, person_id, details) VALUES ($1, $2, $3)`, [kind, personId, JSON.stringify(details)]);

const sortWallets = (ws: WalletRef[]) => [...ws].sort((x, y) => `${x.chain}:${x.address}`.localeCompare(`${y.chain}:${y.address}`));

async function personOf(tx: Query, w: WalletRef): Promise<string | undefined> {
  return (await tx.query(`SELECT person_id FROM identity.wallet WHERE chain = $1 AND address = $2 FOR UPDATE`, [w.chain, w.address])).rows[0]?.person_id;
}

async function addWallet(tx: Query, personId: string, w: WalletRef, p: Proof) {
  await tx.query(`INSERT INTO identity.wallet (chain, address, person_id, proof, message, signature) VALUES ($1, $2, $3, $4, $5, $6)`, [
    w.chain, w.address, personId, p.proof, p.message ?? null, p.signature ?? null,
  ]);
  await log(tx, "wallet_added", personId, { ...w, proof: p.proof });
}

async function newPerson(tx: Query, w: WalletRef | null, p: Proof, details: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await tx.query(`INSERT INTO identity.person (id) VALUES ($1)`, [id]);
  await log(tx, "person_created", id, { ...(w ?? {}), ...details });
  if (w) await addWallet(tx, id, w, p);
  return id;
}

async function attributionOf(tx: Query, personId: string) {
  const r = (await tx.query(`SELECT call_code, source, app, chain, wallet, at FROM identity.attribution WHERE person_id = $1`, [personId])).rows[0];
  return r as { call_code: string; source: string; app: string; chain: string; wallet: string; at: Date } | undefined;
}

/** Moves everything of one person into the other and deletes it. */
async function merge(tx: Query, a: string, b: string): Promise<string> {
  const ua = await attributionOf(tx, a);
  const ub = await attributionOf(tx, b);
  const created = await tx.query(`SELECT id, created_at FROM identity.person WHERE id = ANY($1) FOR UPDATE`, [[a, b]]);
  const createdAt = new Map(created.rows.map((r) => [r.id as string, new Date(r.created_at).getTime()]));
  // The earlier attribution wins; with one, the attributed person; with none, the older person.
  const aFirst = ua && ub ? new Date(ua.at).getTime() <= new Date(ub.at).getTime() : ua ? true : ub ? false : createdAt.get(a)! <= createdAt.get(b)!;
  const [keep, drop] = aFirst ? [a, b] : [b, a];
  const [kept, dropped] = aFirst ? [ua, ub] : [ub, ua];

  await tx.query(`UPDATE identity.wallet SET person_id = $1 WHERE person_id = $2`, [keep, drop]);
  if (dropped && !kept) await tx.query(`UPDATE identity.attribution SET person_id = $1 WHERE person_id = $2`, [keep, drop]);
  else if (dropped) await tx.query(`DELETE FROM identity.attribution WHERE person_id = $1`, [drop]);
  const old = (await tx.query(`SELECT privy_id, email FROM identity.person WHERE id = $1`, [drop])).rows[0];
  await tx.query(`UPDATE identity.person SET privy_id = NULL WHERE id = $1`, [drop]);
  await tx.query(`UPDATE identity.person SET privy_id = COALESCE(privy_id, $2), email = COALESCE(email, $3) WHERE id = $1`, [keep, old?.privy_id ?? null, old?.email ?? null]);
  await tx.query(`UPDATE identity.log SET person_id = $1 WHERE person_id = $2`, [keep, drop]);
  await tx.query(`DELETE FROM identity.person WHERE id = $1`, [drop]);
  await log(tx, "merged", keep, {
    dropped: drop,
    attribution: kept?.call_code ?? dropped?.call_code ?? null,
    // Two calls claimed one person: the earlier keeps them; the other is recorded here.
    losingAttribution: kept && dropped ? { call: dropped.call_code, source: dropped.source, app: dropped.app, wallet: dropped.wallet, at: dropped.at } : null,
  });
  return keep;
}

/** Puts wallets (and optionally a Privy user) under one person, creating or merging as needed. */
async function join(tx: Query, wallets: WalletRef[], p: Proof, privyId?: string): Promise<string> {
  let person: string | undefined = privyId ? (await tx.query(`SELECT id FROM identity.person WHERE privy_id = $1 FOR UPDATE`, [privyId])).rows[0]?.id : undefined;
  // A fixed order, so two requests joining the same wallets lock them alike and never deadlock.
  for (const w of sortWallets(wallets)) {
    const owner = await personOf(tx, w);
    if (!person) person = owner ?? (await newPerson(tx, w, p));
    else if (!owner) await addWallet(tx, person, w, p);
    else if (owner !== person) person = await merge(tx, person, owner);
  }
  return person ?? newPerson(tx, null, p, { privy: privyId });
}

/** Both wallets signed `linkMessage`: one person. Returns the person id. */
export function linkWallets(db: IdentityDb, a: WalletRef, b: WalletRef, p: Proof): Promise<string> {
  return inTx(db, (tx) => join(tx, [a, b], p));
}

/** Several wallets that all signed `linkWalletsMessage`: one person. */
export function linkMany(db: IdentityDb, wallets: WalletRef[], p: Proof): Promise<string> {
  return inTx(db, (tx) => join(tx, wallets, p));
}

/** A Privy login: the Privy user, the verified email and every wallet in the token become one person. */
export function linkPrivy(db: IdentityDb, who: { privyId: string; email: string | null; wallets: WalletRef[] }): Promise<string> {
  return inTx(db, async (tx) => {
    const person = await join(tx, who.wallets, { proof: "privy", message: who.privyId }, who.privyId);
    const before = (await tx.query(`SELECT privy_id, email FROM identity.person WHERE id = $1`, [person])).rows[0];
    if (before?.privy_id !== who.privyId || (who.email && before?.email !== who.email)) {
      await tx.query(`UPDATE identity.person SET privy_id = $2, email = COALESCE($3, email) WHERE id = $1`, [person, who.privyId, who.email]);
      await log(tx, "privy_linked", person, { privy: who.privyId, email: who.email ? "set" : "none" });
    }
    return person;
  });
}

/**
 * First-touch attribution from an app (`app`: "robinhood", "robinhood-testnet", "solana", …), for the wallet `w`
 * signing in there. `hasTraded` answers from that app's own data whether any of the person's wallets on its chain has
 * traded. Refused once the person has an attribution, has traded there, or has a wallet on another chain.
 */
export function attribute(
  db: IdentityDb,
  w: WalletRef,
  code: string,
  p: Proof,
  o: { app: string; hasTraded: (wallets: string[]) => Promise<boolean> },
): Promise<{ personId: string; call: string }> {
  return inTx(db, async (tx) => {
    const call = (await tx.query(`SELECT active FROM identity.call WHERE code = $1`, [code])).rows[0];
    if (!call) throw new IdentityError("UNKNOWN_CALL", "This link is not valid.");
    if (!call.active) throw new IdentityError("CALL_INACTIVE", "This link is no longer active.");
    const person = (await personOf(tx, w)) ?? (await newPerson(tx, w, p));
    if (await attributionOf(tx, person)) throw new IdentityError("ALREADY_ATTRIBUTED", "This account already came through a link.");
    const wallets = (await tx.query(`SELECT chain, address FROM identity.wallet WHERE person_id = $1`, [person])).rows as WalletRef[];
    if (wallets.some((x) => x.chain !== w.chain)) throw new IdentityError("OTHER_APP", "This account already uses another TradrBot app: it keeps the link it came with.");
    if (await o.hasTraded(wallets.map((x) => x.address))) throw new IdentityError("ALREADY_TRADING", "Links are for new accounts: this account has already traded.");
    await tx.query(`INSERT INTO identity.attribution (person_id, call_code, source, app, chain, wallet, message, signature) VALUES ($1, $2, 'signup', $3, $4, $5, $6, $7)`, [
      person, code, o.app, w.chain, w.address, p.message ?? null, p.signature ?? null,
    ]);
    await log(tx, "attributed", person, { call: code, source: "signup", app: o.app, ...w });
    return { personId: person, call: code };
  });
}

/**
 * Admin import (attributions agreed off-app): each wallet's person gets the call unless they already have one. `at`:
 * when the person really came, so merges compare true first touches.
 */
export async function importAttributions(db: IdentityDb, rows: { wallet: WalletRef; code: string; at?: Date }[], o: { admin: string; app: string }) {
  const out: { wallet: WalletRef; code: string; result: "imported" | "already_attributed" | "unknown_call" }[] = [];
  for (const r of rows) {
    const result = await inTx(db, async (tx) => {
      if (!(await tx.query(`SELECT 1 FROM identity.call WHERE code = $1`, [r.code])).rows[0]) return "unknown_call" as const;
      const person = (await personOf(tx, r.wallet)) ?? (await newPerson(tx, r.wallet, { proof: "import" }));
      if (await attributionOf(tx, person)) return "already_attributed" as const;
      await tx.query(`INSERT INTO identity.attribution (person_id, call_code, source, app, chain, wallet, at) VALUES ($1, $2, 'import', $3, $4, $5, COALESCE($6, now()))`, [
        person, r.code, o.app, r.wallet.chain, r.wallet.address, r.at ?? null,
      ]);
      await log(tx, "attributed", person, { call: r.code, source: "import", admin: o.admin, app: o.app, ...r.wallet });
      return "imported" as const;
    });
    out.push({ wallet: r.wallet, code: r.code, result });
  }
  return out;
}

export async function upsertCall(db: IdentityDb, c: CallPartner, admin: string) {
  await inTx(db, async (tx) => {
    await tx.query(
      `INSERT INTO identity.call (code, name, share_bps, payout_chain, payout_address, active, notes, tier) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (code) DO UPDATE SET name = $2, share_bps = $3, payout_chain = $4, payout_address = $5, active = $6, notes = $7, tier = $8, updated_at = now()`,
      [c.code, c.name, c.shareBps, c.payoutChain, c.payoutAddress, c.active, c.notes, c.tier ?? "caller"],
    );
    await log(tx, "call_saved", null, { ...c, admin });
  });
}

// ---------------------------------------------------------------- reads

export async function getCall(db: Query, code: string): Promise<CallPartner | undefined> {
  const r = (await db.query(`SELECT * FROM identity.call WHERE code = $1`, [code])).rows[0];
  return r && { code: r.code, name: r.name, shareBps: r.share_bps, payoutChain: r.payout_chain, payoutAddress: r.payout_address, active: r.active, notes: r.notes, tier: r.tier, parent: r.parent ?? null };
}

export type Activity = { trades: number; volume: bigint; fees: bigint };

/**
 * Per call: people, imported ones, wallets per chain, and — from `activity`, the app's own data for its chain — trades,
 * volume and fees of those wallets (the base of the revenue share, terms still to agree).
 */
export async function callStats(db: Query, o: { chain: Chain; activity: (wallets: string[]) => Promise<Activity> }) {
  const { rows } = await db.query(`
    SELECT c.code, c.name, c.share_bps, c.payout_chain, c.payout_address, c.active, c.tier,
      COUNT(DISTINCT a.person_id) AS people, COUNT(DISTINCT a.person_id) FILTER (WHERE a.source = 'import') AS imported,
      COUNT(DISTINCT w.address) FILTER (WHERE w.chain = 'solana') AS solana_wallets,
      COUNT(DISTINCT w.address) FILTER (WHERE w.chain = 'evm') AS evm_wallets,
      COALESCE(array_agg(DISTINCT w.address) FILTER (WHERE w.chain = $1), '{}') AS chain_wallets
    FROM identity.call c
    LEFT JOIN identity.attribution a ON a.call_code = c.code
    LEFT JOIN identity.wallet w ON w.person_id = a.person_id
    GROUP BY c.code, c.tier ORDER BY c.created_at`, [o.chain]);
  return Promise.all(rows.map(async (r) => {
    const act = (r.chain_wallets as string[]).length ? await o.activity(r.chain_wallets) : { trades: 0, volume: 0n, fees: 0n };
    return {
      code: r.code as string,
      name: r.name as string,
      shareBps: r.share_bps as number,
      tier: r.tier as Tier,
      payout: r.payout_address ? { chain: r.payout_chain as Chain, address: r.payout_address as string } : null,
      active: r.active as boolean,
      people: Number(r.people),
      imported: Number(r.imported),
      wallets: { solana: Number(r.solana_wallets), evm: Number(r.evm_wallets) },
      [o.chain]: { trades: act.trades, volume: act.volume.toString(), fees: act.fees.toString() },
    };
  }));
}

/** A call's people with every wallet, for payouts and audits. */
export async function callPeople(db: Query, code: string) {
  const { rows } = await db.query(
    `SELECT a.person_id, a.source, a.app, a.chain, a.wallet, a.at,
       COALESCE(json_agg(json_build_object('chain', w.chain, 'address', w.address, 'proof', w.proof, 'linkedAt', w.linked_at) ORDER BY w.linked_at) FILTER (WHERE w.address IS NOT NULL), '[]') AS wallets
     FROM identity.attribution a LEFT JOIN identity.wallet w ON w.person_id = a.person_id
     WHERE a.call_code = $1 GROUP BY a.person_id, a.source, a.app, a.chain, a.wallet, a.at ORDER BY a.at`,
    [code],
  );
  return rows.map((r) => ({ personId: r.person_id as string, source: r.source as string, app: r.app as string, attributedWallet: { chain: r.chain as Chain, address: r.wallet as string }, at: new Date(r.at).toISOString(), wallets: r.wallets }));
}

/** What a wallet may see about itself: its call and which chains its person uses (never another wallet's address). */
export async function walletIdentity(db: Query, w: WalletRef) {
  const r = (await db.query(
    `SELECT c.code, c.name, (SELECT array_agg(DISTINCT w2.chain) FROM identity.wallet w2 WHERE w2.person_id = w.person_id) AS chains
     FROM identity.wallet w LEFT JOIN identity.attribution a ON a.person_id = w.person_id LEFT JOIN identity.call c ON c.code = a.call_code
     WHERE w.chain = $1 AND w.address = $2`,
    [w.chain, w.address],
  )).rows[0];
  return { known: !!r, call: r?.code ? { code: r.code as string, name: r.name as string } : null, chains: (r?.chains as Chain[] | null) ?? [w.chain] };
}

/** Every wallet of the person that owns `w` (for its owner only: callers check who is asking). */
export async function personWallets(db: Query, w: WalletRef): Promise<WalletRef[]> {
  const { rows } = await db.query(
    `SELECT w2.chain, w2.address FROM identity.wallet w JOIN identity.wallet w2 ON w2.person_id = w.person_id
     WHERE w.chain = $1 AND w.address = $2 ORDER BY w2.linked_at`,
    [w.chain, w.address],
  );
  return rows.length ? (rows as WalletRef[]) : [w];
}

/** Calls whose payout wallet is one of these wallets (a KOL sees the calls that pay them). */
export async function callsPaying(db: Query, wallets: WalletRef[]): Promise<CallPartner[]> {
  const addresses = wallets.map((w) => w.address);
  if (!addresses.length) return [];
  const { rows } = await db.query(`SELECT * FROM identity.call WHERE payout_address = ANY($1) ORDER BY created_at`, [addresses]);
  return rows.map((r) => ({ code: r.code, name: r.name, shareBps: r.share_bps, payoutChain: r.payout_chain, payoutAddress: r.payout_address, active: r.active, notes: r.notes, tier: r.tier, parent: r.parent ?? null }));
}

/** A wallet proves it is asking for its own data (its linked wallets, its caller dashboard). */
export const addEmailMessage = (w: WalletRef, issuedAt: number) =>
  ["TradrBot: add my email to this wallet", `${w.chain === "evm" ? "EVM" : "Solana"}: ${w.address}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`].join("\n");

/** Every call, newest last. */
export async function allCalls(db: Query): Promise<CallPartner[]> {
  const { rows } = await db.query(`SELECT * FROM identity.call ORDER BY created_at`);
  return rows.map((r) => ({ code: r.code, name: r.name, shareBps: r.share_bps, payoutChain: r.payout_chain, payoutAddress: r.payout_address, active: r.active, notes: r.notes, tier: r.tier, parent: r.parent ?? null }));
}

/** A caller's level by results: active traders brought. */
export const LEVELS = [
  { level: "gold", from: 100 },
  { level: "silver", from: 25 },
  { level: "bronze", from: 0 },
] as const;
export const levelOf = (active: number) => LEVELS.find((l) => active >= l.from)!.level;
