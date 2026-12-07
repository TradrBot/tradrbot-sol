/**
 * Deploys a program from a filled buffer (DeployWithMaxDataLen) without the CLI's local ELF check, which rejects
 * SBPF v3 on older CLIs while the cluster accepts it. The cluster still verifies the binary.
 *
 *   PROGRAM_KEYPAIR=… BUFFER_KEYPAIR=… AUTHORITY_KEYPAIR=… MAX_LEN=1300000 pnpm tsx src/scripts/deploy-buffer.ts
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, SystemProgram, Transaction,
  TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const kp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p.replace(/^~/, homedir()), "utf8"))));
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const program = kp(process.env.PROGRAM_KEYPAIR!);
const buffer = kp(process.env.BUFFER_KEYPAIR!).publicKey;
const authority = kp(process.env.AUTHORITY_KEYPAIR!);
const maxLen = BigInt(process.env.MAX_LEN ?? "1300000");

const [programData] = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER);
const PROGRAM_SIZE = 36; // UpgradeableLoaderState::Program
const data = Buffer.alloc(12);
data.writeUInt32LE(2, 0); // DeployWithMaxDataLen
data.writeBigUInt64LE(maxLen, 4);

const tx = new Transaction().add(
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
  SystemProgram.createAccount({
    fromPubkey: authority.publicKey, newAccountPubkey: program.publicKey, space: PROGRAM_SIZE, programId: LOADER,
    lamports: await conn.getMinimumBalanceForRentExemption(PROGRAM_SIZE),
  }),
  new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: authority.publicKey, isSigner: true, isWritable: true },
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program.publicKey, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: authority.publicKey, isSigner: true, isWritable: false },
    ],
    data,
  }),
);
const sig = await sendAndConfirmTransaction(conn, tx, [authority, program], { commitment: "confirmed" });
console.log(`deployed ${program.publicKey.toBase58()} · ${sig}`);
