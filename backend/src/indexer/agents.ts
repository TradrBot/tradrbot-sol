/**
 * AI agents: a wallet labels one of its session keys as its agent (Claude, GPT… or its own bot). The key is an ordinary
 * session key (opens and closes, never withdraws); the label makes its trades count as the agent's, and the registrar
 * marks it on-chain (`set_agent_key`) so its positions pay `agent_fee_bps`.
 */
import { type Address, type KeyPairSigner } from "@solana/kit";
import { fetchAllMaybeUserAccount, fetchMaybeSession, findSessionPda, findUserAccountPda, getSetAgentKeyInstruction, type Session } from "@tradrbot/solana-client";

import { programId } from "../shared/config.js";
import { safeError } from "../shared/process.js";
import { configAddress, readConfig, type Rpc, type Sender } from "../shared/solana.js";

export const AGENT_MODELS = ["claude", "gpt", "grok", "gemini", "deepseek", "kimi", "qwen", "other"] as const;
export type AgentModel = (typeof AGENT_MODELS)[number];

export function checkAgentName(raw: unknown): { ok: true; name: string } | { ok: false; message: string } {
  if (typeof raw !== "string") return { ok: false, message: "Name must be text." };
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length < 1 || name.length > 24) return { ok: false, message: "Name must be 1-24 characters." };
  if (/[<>]/.test(name)) return { ok: false, message: "Name cannot contain < or >." };
  return { ok: true, name };
}

export type SessionStatus = { status: "active" | "expired" | "revoked"; expiresAt: number | null; isAgent: boolean };

/** On-chain status of `key` as a session key of `wallet`: revoked if missing or from an older epoch. */
export async function sessionStatus(rpc: Rpc, wallet: Address, keys: Address[]): Promise<SessionStatus[]> {
  const opts = { programAddress: programId() };
  const [userAccount] = await findUserAccountPda({ owner: wallet }, opts);
  const sessions = await Promise.all(keys.map(async (key) => fetchMaybeSession(rpc, (await findSessionPda({ user: wallet, key }, opts))[0], { commitment: "confirmed" })));
  const [user] = await fetchAllMaybeUserAccount(rpc, [userAccount], { commitment: "confirmed" });
  const epoch = user?.exists ? user.data.sessionEpoch : 0n;
  const now = BigInt(Math.floor(Date.now() / 1000));
  return sessions.map((s) => {
    if (!s.exists || s.data.epoch !== epoch) return { status: "revoked", expiresAt: null, isAgent: false };
    const d: Session = s.data;
    return { status: d.expiry <= now ? "expired" : "active", expiresAt: Number(d.expiry), isAgent: d.isAgent };
  });
}

/**
 * Marks agent keys on-chain from the registrar wallet (AGENT_REGISTRAR_KEYPAIR), one transaction at a time. Only a live
 * session the wallet itself registered (it cost the wallet a signature): made-up keys never make this wallet pay.
 */
export function createRegistrar(o: { rpc: Rpc; signer: KeyPairSigner; send: Sender; log: (m: string) => void }) {
  let queue: Promise<unknown> = Promise.resolve();
  let isRegistrar: boolean | undefined;

  async function markNow(wallet: Address, key: Address) {
    isRegistrar ??= (await readConfig(o.rpc)).agentRegistrar === o.signer.address;
    if (!isRegistrar) return;
    const [s] = await sessionStatus(o.rpc, wallet, [key]);
    if (s?.status !== "active" || s.isAgent) return;
    const [session] = await findSessionPda({ user: wallet, key }, { programAddress: programId() });
    const sig = await o.send([getSetAgentKeyInstruction({ signer: o.signer, config: await configAddress(), session, isAgent: true }, { programAddress: programId() })]);
    o.log(`agent key ${key} of ${wallet} marked on-chain · ${sig}`);
  }

  return {
    /** Queues the mark (never throws: failures are logged and retried by the next backfill). */
    mark(wallet: Address, key: Address) {
      queue = queue.then(() => markNow(wallet, key)).catch((e) => o.log(`could not mark agent key ${key}: ${safeError(e)}`));
      return queue;
    },
    async backfill(keys: { key: string; wallet: string }[]) {
      for (const k of keys) await this.mark(k.wallet as Address, k.key as Address);
    },
  };
}
export type Registrar = ReturnType<typeof createRegistrar>;
