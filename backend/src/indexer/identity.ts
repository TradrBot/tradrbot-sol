/**
 * Identity: one person across chains and logins, and the call (KOL / community) that brought them. It exists so a
 * call keeps its users when they move (Robinhood Chain → Solana, testnet → mainnet, wallet → email login): revenue
 * share is owed per person, not per wallet.
 *
 * Rules:
 * - A wallet belongs to one user. Wallets join a user only with proof: both wallets signing the same text
 *   (`linkMessage`), an admin import (Robinhood attributions), or a Privy identity token (same login: email/Google
 *   and the wallets Privy verified).
 * - Attribution is first-touch and permanent: set once per user, never overwritten. Through the app only for a person
 *   with no trades on Solana and no linked EVM wallet (Robinhood users bring theirs through the import).
 * - Linking two wallets that already belong to different users merges them. The user with the earlier attribution
 *   wins (or the older one); a losing attribution is kept in `identity_log`, never silently dropped.
 * Every change writes `identity_log`.
 */
import { randomUUID } from "node:crypto";

import { getAddress, isAddress as isEvmAddress } from "viem";
import { isAddress as isSolanaAddress } from "@solana/kit";

import type { Db, Tx } from "./db.js";

export type Chain = "solana" | "evm";
export type WalletRef = { chain: Chain; address: string };
export type Proof = { proof: "signature" | "import" | "privy"; message?: string; signature?: string };
export type CallPartner = {
  code: string;
  name: string;
  shareBps: number;
  payoutChain: Chain | null;
  payoutAddress: string | null;
  active: boolean;
  notes: string;
};

export const CALL_CODE_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export class IdentityError extends Error {
  constructor(
    readonly code: "INVALID_WALLET" | "UNKNOWN_CALL" | "CALL_INACTIVE" | "ALREADY_ATTRIBUTED" | "ALREADY_TRADING" | "HAS_EVM_WALLET",
    message: string,
  ) {
    super(message);
  }
}

/** Canonical form: base58 as is (case-sensitive), EVM checksummed. Throws on anything else. */
export function normalizeWallet(chain: unknown, address: unknown): WalletRef {
  const a = String(address ?? "").trim();
  if (chain === "solana" && isSolanaAddress(a)) return { chain, address: a };
  if (chain === "evm" && isEvmAddress(a, { strict: false })) return { chain, address: getAddress(a) };
  throw new IdentityError("INVALID_WALLET", `Invalid ${String(chain)} wallet address.`);
}

/** One transaction; retried once when a concurrent request created the same wallet or user first (unique violation). */
async function inTx<T>(db: Db, fn: (tx: Tx) => Promise<T>, retry = true): Promise<T> {
  try {
    return await once(db, fn);
  } catch (e) {
    if (retry && (e as { code?: string }).code === "23505") return once(db, fn);
    throw e;
  }
}

async function once<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    const out = await fn(tx);
    await tx.query("COMMIT");
    return out;
  } catch (e) {
    await tx.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    tx.release();
  }
}

const log = (tx: Tx, kind: string, userId: string | null, details: Record<string, unknown>) =>
  tx.query(`INSERT INTO identity_log (kind, user_id, details) VALUES ($1, $2, $3)`, [kind, userId, JSON.stringify(details)]);

async function userOf(tx: Tx, w: WalletRef): Promise<string | undefined> {
  const { rows } = await tx.query(`SELECT user_id FROM user_wallet WHERE chain = $1 AND address = $2 FOR UPDATE`, [w.chain, w.address]);
  return rows[0]?.user_id as string | undefined;
}

async function addWallet(tx: Tx, userId: string, w: WalletRef, p: Proof) {
  await tx.query(`INSERT INTO user_wallet (chain, address, user_id, proof, message, signature) VALUES ($1, $2, $3, $4, $5, $6)`, [
    w.chain, w.address, userId, p.proof, p.message ?? null, p.signature ?? null,
  ]);
  await log(tx, "wallet_added", userId, { ...w, proof: p.proof });
}

async function newUser(tx: Tx, w: WalletRef, p: Proof): Promise<string> {
  const id = randomUUID();
  await tx.query(`INSERT INTO app_user (id) VALUES ($1)`, [id]);
  await log(tx, "user_created", id, { ...w });
  await addWallet(tx, id, w, p);
  return id;
}

/** The wallet's user, created with this wallet alone if it has none. */
async function ensureUser(tx: Tx, w: WalletRef, p: Proof): Promise<string> {
  return (await userOf(tx, w)) ?? newUser(tx, w, p);
}

async function attributionOf(tx: Tx, userId: string) {
  const { rows } = await tx.query(`SELECT call_code, source, chain, wallet, at FROM attribution WHERE user_id = $1`, [userId]);
  return rows[0] as { call_code: string; source: string; chain: string; wallet: string; at: Date } | undefined;
}

/** Moves everything of `drop` into `keep` and deletes `drop`. */
async function merge(tx: Tx, a: string, b: string): Promise<string> {
  const [ua, ub] = await Promise.all([attributionOf(tx, a), attributionOf(tx, b)]);
  const created = await tx.query(`SELECT id, created_at FROM app_user WHERE id = ANY($1) FOR UPDATE`, [[a, b]]);
  const createdAt = new Map(created.rows.map((r) => [r.id as string, (r.created_at as Date).getTime()]));
  // The earlier attribution wins; with none or one, the attributed user; otherwise the older user.
  const aFirst = ua && ub ? ua.at.getTime() <= ub.at.getTime() : ua ? true : ub ? false : createdAt.get(a)! <= createdAt.get(b)!;
  const [keep, drop] = aFirst ? [a, b] : [b, a];
  const [kept, dropped] = aFirst ? [ua, ub] : [ub, ua];

  await tx.query(`UPDATE user_wallet SET user_id = $1 WHERE user_id = $2`, [keep, drop]);
  if (dropped && !kept) await tx.query(`UPDATE attribution SET user_id = $1 WHERE user_id = $2`, [keep, drop]);
  else if (dropped) await tx.query(`DELETE FROM attribution WHERE user_id = $1`, [drop]);
  const { rows } = await tx.query(`SELECT privy_id, email FROM app_user WHERE id = $1`, [drop]);
  await tx.query(`UPDATE app_user SET privy_id = NULL WHERE id = $1`, [drop]);
  await tx.query(`UPDATE app_user SET privy_id = COALESCE(privy_id, $2), email = COALESCE(email, $3) WHERE id = $1`, [keep, rows[0]?.privy_id ?? null, rows[0]?.email ?? null]);
  await tx.query(`UPDATE identity_log SET user_id = $1 WHERE user_id = $2`, [keep, drop]);
  await tx.query(`DELETE FROM app_user WHERE id = $1`, [drop]);
  await log(tx, "merged", keep, {
    dropped: drop,
    attribution: kept?.call_code ?? dropped?.call_code ?? null,
    // Two calls claimed one person: the earlier keeps them; the other is recorded here.
    losingAttribution: kept && dropped ? { call: dropped.call_code, source: dropped.source, wallet: dropped.wallet, at: dropped.at } : null,
  });
  return keep;
}

/** Puts both wallets under one user (creating or merging as needed). Returns the user id. */
export function linkWallets(db: Db, a: WalletRef, b: WalletRef, p: Proof): Promise<string> {
  return inTx(db, async (tx) => {
    // Lock both rows in a fixed order so two links of the same pair can't deadlock.
    const [first, second] = [a, b].sort((x, y) => `${x.chain}:${x.address}`.localeCompare(`${y.chain}:${y.address}`)) as [WalletRef, WalletRef];
    const [u1, u2] = [await userOf(tx, first), await userOf(tx, second)];
    if (u1 && u2) return u1 === u2 ? u1 : merge(tx, u1, u2);
    if (u1) return addWallet(tx, u1, second, p).then(() => u1);
    if (u2) return addWallet(tx, u2, first, p).then(() => u2);
    const id = await newUser(tx, first, p);
    await addWallet(tx, id, second, p);
    return id;
  });
}

/**
 * A Privy login: the Privy user, their verified email and every wallet in the token become one person (merging any
 * users those wallets already had, same rules as `linkWallets`). Returns the user id.
 */
export function linkPrivy(db: Db, who: { privyId: string; email: string | null; wallets: WalletRef[] }): Promise<string> {
  return inTx(db, async (tx) => {
    const p: Proof = { proof: "privy", message: who.privyId };
    const byPrivy = (await tx.query(`SELECT id FROM app_user WHERE privy_id = $1 FOR UPDATE`, [who.privyId])).rows[0]?.id as string | undefined;
    const wallets = [...who.wallets].sort((x, y) => `${x.chain}:${x.address}`.localeCompare(`${y.chain}:${y.address}`));
    let user = byPrivy;
    for (const w of wallets) {
      const u = await userOf(tx, w);
      if (!user) user = u ?? (await newUser(tx, w, p));
      else if (!u) await addWallet(tx, user, w, p);
      else if (u !== user) user = await merge(tx, user, u);
    }
    if (!user) {
      user = randomUUID();
      await tx.query(`INSERT INTO app_user (id) VALUES ($1)`, [user]);
      await log(tx, "user_created", user, { privy: who.privyId });
    }
    const before = (await tx.query(`SELECT privy_id, email FROM app_user WHERE id = $1`, [user])).rows[0];
    if (before.privy_id !== who.privyId || (who.email && before.email !== who.email)) {
      await tx.query(`UPDATE app_user SET privy_id = $2, email = COALESCE($3, email) WHERE id = $1`, [user, who.privyId, who.email]);
      await log(tx, "privy_linked", user, { privy: who.privyId, email: who.email ? "set" : "none" });
    }
    return user;
  });
}

/**
 * First-touch attribution from the app: the wallet signed `callMessage`. Refused once the person has an attribution,
 * a Solana trade on any of their wallets, or a linked EVM wallet (Robinhood users come through `importAttributions`).
 */
export function attribute(db: Db, w: WalletRef, code: string, p: Proof): Promise<{ userId: string; call: string }> {
  return inTx(db, async (tx) => {
    const call = await tx.query(`SELECT active FROM call_partner WHERE code = $1`, [code]);
    if (!call.rows[0]) throw new IdentityError("UNKNOWN_CALL", "This link is not valid.");
    if (!call.rows[0].active) throw new IdentityError("CALL_INACTIVE", "This link is no longer active.");
    const userId = await ensureUser(tx, w, p);
    if (await attributionOf(tx, userId)) throw new IdentityError("ALREADY_ATTRIBUTED", "This account already came through a link.");
    const wallets = await tx.query(`SELECT chain, address FROM user_wallet WHERE user_id = $1`, [userId]);
    if (wallets.rows.some((r) => r.chain === "evm")) throw new IdentityError("HAS_EVM_WALLET", "Accounts from Robinhood Chain keep the link they came with.");
    const solana = wallets.rows.filter((r) => r.chain === "solana").map((r) => r.address as string);
    const traded = await tx.query(`SELECT 1 FROM trader WHERE address = ANY($1) AND trades > 0 LIMIT 1`, [solana]);
    if (traded.rows[0]) throw new IdentityError("ALREADY_TRADING", "Links are for new accounts: this account has already traded.");
    await tx.query(`INSERT INTO attribution (user_id, call_code, source, chain, wallet, message, signature) VALUES ($1, $2, 'signup', $3, $4, $5, $6)`, [
      userId, code, w.chain, w.address, p.message ?? null, p.signature ?? null,
    ]);
    await log(tx, "attributed", userId, { call: code, source: "signup", ...w });
    return { userId, call: code };
  });
}

/**
 * Admin import (Robinhood attributions, or anything agreed off-app): each wallet's user gets the call unless they
 * already have one. Returns what happened per row.
 */
export async function importAttributions(db: Db, rows: { wallet: WalletRef; code: string; at?: Date }[], admin: string) {
  const out: { wallet: WalletRef; code: string; at?: Date; result: "imported" | "already_attributed" | "unknown_call" }[] = [];
  for (const r of rows) {
    out.push({
      ...r,
      result: await inTx(db, async (tx) => {
        if (!(await tx.query(`SELECT 1 FROM call_partner WHERE code = $1`, [r.code])).rows[0]) return "unknown_call" as const;
        const userId = await ensureUser(tx, r.wallet, { proof: "import" });
        if (await attributionOf(tx, userId)) return "already_attributed" as const;
        // `at`: when the person really came (e.g. the Robinhood referral date), so merges compare true first touches.
        await tx.query(`INSERT INTO attribution (user_id, call_code, source, chain, wallet, at) VALUES ($1, $2, 'import', $3, $4, COALESCE($5, now()))`, [
          userId, r.code, r.wallet.chain, r.wallet.address, r.at ?? null,
        ]);
        await log(tx, "attributed", userId, { call: r.code, source: "import", admin, ...r.wallet });
        return "imported" as const;
      }),
    });
  }
  return out;
}

export async function upsertCall(db: Db, c: CallPartner, admin: string) {
  await inTx(db, async (tx) => {
    await tx.query(
      `INSERT INTO call_partner (code, name, share_bps, payout_chain, payout_address, active, notes) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (code) DO UPDATE SET name = $2, share_bps = $3, payout_chain = $4, payout_address = $5, active = $6, notes = $7, updated_at = now()`,
      [c.code, c.name, c.shareBps, c.payoutChain, c.payoutAddress, c.active, c.notes],
    );
    await log(tx, "call_saved", null, { ...c, admin });
  });
}

export async function getCall(db: Db, code: string): Promise<CallPartner | undefined> {
  const { rows } = await db.query(`SELECT * FROM call_partner WHERE code = $1`, [code]);
  const r = rows[0];
  return r && { code: r.code, name: r.name, shareBps: r.share_bps, payoutChain: r.payout_chain, payoutAddress: r.payout_address, active: r.active, notes: r.notes };
}

/** Per call: people, their wallets, and their Solana volume and fees (the base of any revenue share, still to agree). */
export async function callStats(db: Db) {
  const { rows } = await db.query(`
    SELECT c.code, c.name, c.share_bps, c.payout_chain, c.payout_address, c.active,
      COUNT(DISTINCT a.user_id) AS users,
      COUNT(DISTINCT w.address) FILTER (WHERE w.chain = 'solana') AS solana_wallets,
      COUNT(DISTINCT w.address) FILTER (WHERE w.chain = 'evm') AS evm_wallets,
      COUNT(DISTINCT a.user_id) FILTER (WHERE a.source = 'import') AS imported,
      COALESCE(SUM(t.volume), 0) AS volume, COALESCE(SUM(t.fees_paid), 0) AS fees, COALESCE(SUM(t.trades), 0) AS trades
    FROM call_partner c
    LEFT JOIN attribution a ON a.call_code = c.code
    LEFT JOIN user_wallet w ON w.user_id = a.user_id
    LEFT JOIN trader t ON w.chain = 'solana' AND t.address = w.address
    GROUP BY c.code ORDER BY c.created_at`);
  return rows.map((r) => ({
    code: r.code as string,
    name: r.name as string,
    shareBps: r.share_bps as number,
    payout: r.payout_address ? { chain: r.payout_chain as Chain, address: r.payout_address as string } : null,
    active: r.active as boolean,
    users: Number(r.users),
    imported: Number(r.imported),
    wallets: { solana: Number(r.solana_wallets), evm: Number(r.evm_wallets) },
    trades: Number(r.trades),
    volume: String(r.volume),
    fees: String(r.fees),
  }));
}

/** A call's people with every wallet, for payouts and audits. */
export async function callUsers(db: Db, code: string) {
  const { rows } = await db.query(
    `SELECT a.user_id, a.source, a.chain, a.wallet, a.at,
       COALESCE(json_agg(json_build_object('chain', w.chain, 'address', w.address, 'proof', w.proof, 'linkedAt', w.linked_at) ORDER BY w.linked_at) FILTER (WHERE w.address IS NOT NULL), '[]') AS wallets
     FROM attribution a LEFT JOIN user_wallet w ON w.user_id = a.user_id
     WHERE a.call_code = $1 GROUP BY a.user_id ORDER BY a.at`,
    [code],
  );
  return rows.map((r) => ({ userId: r.user_id as string, source: r.source as string, attributedWallet: { chain: r.chain as Chain, address: r.wallet as string }, at: (r.at as Date).toISOString(), wallets: r.wallets }));
}

/** What a wallet may see about itself: its call and whether it is linked to another chain (no other addresses). */
export async function walletIdentity(db: Db, w: WalletRef) {
  const { rows } = await db.query(
    `SELECT c.code, c.name, (SELECT array_agg(DISTINCT w2.chain) FROM user_wallet w2 WHERE w2.user_id = w.user_id) AS chains
     FROM user_wallet w LEFT JOIN attribution a ON a.user_id = w.user_id LEFT JOIN call_partner c ON c.code = a.call_code
     WHERE w.chain = $1 AND w.address = $2`,
    [w.chain, w.address],
  );
  const r = rows[0];
  return { known: !!r, call: r?.code ? { code: r.code as string, name: r.name as string } : null, chains: (r?.chains as Chain[] | null) ?? [w.chain] };
}
