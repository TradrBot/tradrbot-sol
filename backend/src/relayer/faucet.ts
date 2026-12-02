/**
 * Test faucet (never on mainnet): POST /faucet { address } mints test USDG to the wallet's ATA. Needs FAUCET_KEYPAIR,
 * the mint authority of FAUCET_MINT (a Token-2022 test mint whose address is the program's collateral mint on that
 * cluster). Its own wallet, so it never competes with the relayer. One claim per wallet and per IP every cooldown.
 */
import { isAddress, type Address } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction, getMintToCheckedInstruction, TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";

import { cluster, env, envNumber } from "../shared/config.js";
import { createSender, loadKeypair, type Connection } from "../shared/solana.js";

export class FaucetError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function createFaucet(conn: Connection, collateralMint: Address) {
  if (cluster() === "mainnet" || !process.env.FAUCET_KEYPAIR) return undefined;
  if (env("FAUCET_MINT") !== collateralMint) throw new Error("FAUCET_MINT is not the program's collateral mint");
  const { signer } = await loadKeypair("FAUCET_KEYPAIR");
  const send = createSender(conn, signer);
  const amount = BigInt(envNumber("FAUCET_USDG", 1000)) * 1_000_000n;
  const cooldownMs = envNumber("FAUCET_COOLDOWN_HOURS", 24) * 3_600_000;
  const last = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();

  return async function claim(raw: unknown, ip: string) {
    if (typeof raw !== "string" || !isAddress(raw)) throw new FaucetError(400, "BadRequest", "invalid address");
    const owner = raw as Address;
    const now = Date.now();
    // Local requests all share one IP: there, only per wallet.
    const keys = /^(127\.|::1$|::ffff:127\.)/.test(ip) ? [owner] : [owner, `ip:${ip}`];
    if (keys.some((k) => now - (last.get(k) ?? 0) < cooldownMs)) throw new FaucetError(429, "RateLimited", "already claimed, try again later");
    for (const k of keys) last.set(k, now);
    const [ata] = await findAssociatedTokenPda({ owner, mint: collateralMint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS });
    const job = queue.then(() =>
      send([
        getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata, owner, mint: collateralMint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS }),
        getMintToCheckedInstruction({ mint: collateralMint, token: ata, mintAuthority: signer, amount, decimals: 6 }),
      ]),
    );
    queue = job.catch(() => undefined);
    try {
      const signature = await job;
      return { signature, amount: (amount / 1_000_000n).toString() };
    } catch (e) {
      for (const k of keys) last.delete(k);
      throw e;
    }
  };
}
