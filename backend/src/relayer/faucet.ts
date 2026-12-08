/**
 * Test faucet (never on mainnet): POST /faucet { address } mints test USDG to the wallet's ATA. Needs FAUCET_KEYPAIR,
 * the mint authority of FAUCET_MINT (a Token-2022 test mint whose address is the program's collateral mint on that
 * cluster). Its own wallet, so it never competes with the relayer. One claim per wallet, and a few per IP, every cooldown.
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
  const perIp = envNumber("FAUCET_CLAIMS_PER_IP", 5);
  const last = new Map<string, number>();
  const byIp = new Map<string, number[]>();
  let queue: Promise<unknown> = Promise.resolve();

  return async function claim(raw: unknown, ip: string) {
    if (typeof raw !== "string" || !isAddress(raw)) throw new FaucetError(400, "BadRequest", "invalid address");
    const owner = raw as Address;
    const now = Date.now();
    // One claim per wallet per cooldown; an IP gets a few (one person testing two wallets, people on the same Wi-Fi),
    // so a script can't drain it. Local requests all share one IP: there, only per wallet.
    if (now - (last.get(owner) ?? 0) < cooldownMs) throw new FaucetError(429, "RateLimited", "already claimed, try again later");
    const local = /^(127\.|::1$|::ffff:127\.)/.test(ip);
    const ipKey = `ip:${ip}`;
    const recent = local ? [] : (byIp.get(ipKey) ?? []).filter((t) => now - t < cooldownMs);
    if (recent.length >= perIp) throw new FaucetError(429, "RateLimited", "already claimed, try again later");
    last.set(owner, now);
    if (!local) byIp.set(ipKey, [...recent, now]);
    const undo = () => {
      last.delete(owner);
      if (!local) byIp.set(ipKey, recent);
    };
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
      undo();
      throw e;
    }
  };
}
