/**
 * RPC clients, keypairs, program accounts and a send helper for the services that sign their own transactions
 * (keepers, relayer heartbeat). Instructions and accounts always go through the generated client.
 */
import { readFileSync } from "node:fs";

import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getBase58Decoder,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import {
  MARKET_DISCRIMINATOR,
  POSITION_DISCRIMINATOR,
  SESSION_DISCRIMINATOR,
  USER_ACCOUNT_DISCRIMINATOR,
  findConfigPda,
  getMarketDecoder,
  getPositionDecoder,
  getSessionDecoder,
  getUserAccountDecoder,
  fetchConfig,
  type Market,
  type Position,
  type Session,
  type UserAccount,
} from "@tradrbot/solana-client";

import { env, envNumber, programId } from "./config.js";

export type Rpc = ReturnType<typeof createSolanaRpc>;

export function connect() {
  const rpcUrl = env("RPC_URL", "http://127.0.0.1:8899");
  const wsUrl = env("WS_URL", rpcUrl.replace(/^http/, "ws").replace(/:8899\b/, ":8900"));
  return { rpcUrl, rpc: createSolanaRpc(rpcUrl), subscriptions: createSolanaRpcSubscriptions(wsUrl) };
}
export type Connection = ReturnType<typeof connect>;

/** A Solana CLI keypair file (JSON array of 64 bytes). The secret bytes are also returned for the Pyth and Metaplex SDKs. */
export async function loadKeypair(envName: string): Promise<{ signer: KeyPairSigner; secret: Uint8Array }> {
  const secret = Uint8Array.from(JSON.parse(readFileSync(env(envName), "utf8")) as number[]);
  if (secret.length !== 64) throw new Error(`${envName}: not a 64-byte keypair file`);
  return { signer: await createKeyPairSignerFromBytes(secret), secret };
}

export const configAddress = async () => (await findConfigPda({ programAddress: programId() }))[0];
export const readConfig = async (rpc: Rpc) => (await fetchConfig(rpc, await configAddress(), { commitment: "confirmed" })).data;

/** Every program account of one type, filtered by its Anchor discriminator (plus optional memcmp filters). */
export async function programAccounts<T>(
  rpc: Rpc,
  discriminator: Uint8Array,
  decode: (data: Uint8Array) => T,
  extra: { offset: bigint; bytes: string }[] = [],
): Promise<{ address: Address; data: T }[]> {
  const filters = [{ offset: 0n, bytes: getBase58Decoder().decode(discriminator) }, ...extra].map((f) => ({
    memcmp: { offset: f.offset, bytes: f.bytes as never, encoding: "base58" as const },
  }));
  const accounts = await rpc.getProgramAccounts(programId(), { encoding: "base64", commitment: "confirmed", filters }).send();
  return accounts.map((a) => ({ address: a.pubkey, data: decode(Buffer.from(a.account.data[0], "base64")) }));
}

export const allMarkets = (rpc: Rpc): Promise<{ address: Address; data: Market }[]> =>
  programAccounts(rpc, MARKET_DISCRIMINATOR, (d) => getMarketDecoder().decode(d));
export const allPositions = (rpc: Rpc): Promise<{ address: Address; data: Position }[]> =>
  programAccounts(rpc, POSITION_DISCRIMINATOR, (d) => getPositionDecoder().decode(d));
/** Activated user accounts: `activated` sits after discriminator, owner, balance, queued (8 + 32 + 8 + 8). */
export const activatedUsers = (rpc: Rpc): Promise<{ address: Address; data: UserAccount }[]> =>
  programAccounts(rpc, USER_ACCOUNT_DISCRIMINATOR, (d) => getUserAccountDecoder().decode(d), [{ offset: 56n, bytes: "2" }]);

/** A wallet's sessions whose rent `rentPayer` paid (Session: 8 | user 32 | key 32 | expiry 8 | epoch 8 | is_agent 1 | rent_payer). */
export const sessionsFundedBy = (rpc: Rpc, user: Address, rentPayer: Address): Promise<{ address: Address; data: Session }[]> =>
  programAccounts(rpc, SESSION_DISCRIMINATOR, (d) => getSessionDecoder().decode(d), [
    { offset: 8n, bytes: user },
    { offset: 89n, bytes: rentPayer },
  ]);

export type SendOptions = { computeUnits?: number; microLamportsPerCu?: bigint };

/** Builds, signs, simulates (preflight), sends and confirms one transaction paid by `payer`. */
export function createSender(conn: Connection, payer: KeyPairSigner) {
  const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc: conn.rpc, rpcSubscriptions: conn.subscriptions });
  const priority = BigInt(envNumber("PRIORITY_MICROLAMPORTS", 0));
  return async function send(instructions: Instruction[], o: SendOptions = {}): Promise<Signature> {
    const { value: blockhash } = await conn.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const budget = [
      ...(o.computeUnits ? [getSetComputeUnitLimitInstruction({ units: o.computeUnits })] : []),
      ...((o.microLamportsPerCu ?? priority) > 0n ? [getSetComputeUnitPriceInstruction({ microLamports: o.microLamportsPerCu ?? priority })] : []),
    ];
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([...budget, ...instructions], m),
    );
    const tx = await signTransactionMessageWithSigners(message);
    await sendAndConfirm(tx as Parameters<typeof sendAndConfirm>[0], { commitment: "confirmed" });
    return getSignatureFromTransaction(tx);
  };
}
export type Sender = ReturnType<typeof createSender>;
