/**
 * What wallets sign off-chain (Solana `signMessage`: ed25519 over the UTF-8 text, base58 signature). Each text must match
 * the app's (`frontend/src/lib/*.js`) byte for byte; the last line binds it to the cluster.
 */
import { verifyMessage as verifyEvmSignature, isAddress as isEvmAddress, type Hex } from "viem";
import { getBase58Encoder, getPublicKeyFromAddress, getUtf8Encoder, isAddress, verifySignature, type SignatureBytes } from "@solana/kit";

const iso = (unix: number) => new Date(unix * 1000).toISOString();

/** Signatures older than this (or that far in the future) are refused. */
export const MAX_SIGNATURE_AGE_SECONDS = 15 * 60;

export const freshIssuedAt = (issuedAt: unknown, maxAge = MAX_SIGNATURE_AGE_SECONDS): issuedAt is number =>
  Number.isInteger(issuedAt) && Math.abs(Date.now() / 1000 - (issuedAt as number)) <= maxAge;

export const profileMessage = (wallet: string, username: string, nonce: string, expires: number, cluster: string) =>
  ["TRADR profile", `Wallet: ${wallet}`, `Username: ${username}`, `Nonce: ${nonce}`, `Expires: ${iso(expires)}`, `Cluster: ${cluster}`].join("\n");

export const referralMessage = (referee: string, referrer: string, issuedAt: number, cluster: string) =>
  ["TradrBot referral", `I was invited by ${referrer}`, `Wallet: ${referee}`, `Issued: ${iso(issuedAt)}`, `Cluster: ${cluster}`].join("\n");

export const agentMessage = (wallet: string, key: string, model: string, name: string, issuedAt: number, cluster: string) =>
  ["TradrBot agent", `Wallet: ${wallet}`, `Agent key: ${key}`, `Model: ${model}`, `Name: ${name}`, `Issued: ${iso(issuedAt)}`, `Cluster: ${cluster}`].join("\n");

export const controlMessage = (wallet: string, key: string, action: string, issuedAt: number, cluster: string) =>
  ["TradrBot agent control", `Wallet: ${wallet}`, `Agent key: ${key}`, `Action: ${action}`, `Issued: ${iso(issuedAt)}`, `Cluster: ${cluster}`].join("\n");

/** A new wallet says which call (KOL / community) brought it. Once per person, before any trade. */
export const callMessage = (wallet: string, code: string, issuedAt: number, cluster: string) =>
  ["TradrBot call", `I came from: ${code}`, `Wallet: ${wallet}`, `Issued: ${iso(issuedAt)}`, `Cluster: ${cluster}`].join("\n");

/** Both wallets sign this same text (Solana `signMessage`, EVM `personal_sign`): they belong to one person. */
export const linkMessage = (solana: string, evm: string, issuedAt: number, cluster: string) =>
  ["TradrBot link wallets", "These two wallets belong to the same person.", `Solana: ${solana}`, `EVM: ${evm}`, `Issued: ${iso(issuedAt)}`, `Cluster: ${cluster}`].join("\n");

export const adminMessage = (wallet: string, issuedAt: number, cluster: string) =>
  ["TradrBot admin", `Wallet: ${wallet}`, `Issued: ${iso(issuedAt)}`, `Cluster: ${cluster}`].join("\n");

/** Did `signer` sign `message`? False for anything malformed (address, base58, length). */
export async function verifyMessage(signer: string, message: string, signature: unknown): Promise<boolean> {
  if (!isAddress(signer) || typeof signature !== "string" || signature.length > 100) return false;
  try {
    const sig = getBase58Encoder().encode(signature);
    if (sig.length !== 64) return false;
    return await verifySignature(await getPublicKeyFromAddress(signer), sig as SignatureBytes, getUtf8Encoder().encode(message));
  } catch {
    return false;
  }
}

/** Did EVM wallet `signer` `personal_sign` `message`? EOAs only (Privy embedded and browser wallets); no RPC. */
export async function verifyEvmMessage(signer: string, message: string, signature: unknown): Promise<boolean> {
  if (!isEvmAddress(signer, { strict: false }) || typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
  try {
    return await verifyEvmSignature({ address: signer as Hex, message, signature: signature as Hex });
  } catch {
    return false;
  }
}
