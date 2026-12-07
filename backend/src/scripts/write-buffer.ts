/**
 * Writes a program binary into an upgradeable-loader buffer, chunk by chunk, skipping nothing the cluster already
 * holds identically. Needed while the installed Solana CLI is too old to accept SBPF v3 binaries locally
 * (devnet only takes v3). Then: solana program deploy --buffer <BUFFER> --program-id … (the cluster validates it).
 *
 *   BUFFER_KEYPAIR=… AUTHORITY_KEYPAIR=… SO=target/deploy/tradrbot_solana.so pnpm tsx scripts/write-buffer.ts
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram, sendAndConfirmTransaction } from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const kp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p.replace(/^~/, homedir()), "utf8"))));
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const buffer = kp(process.env.BUFFER_KEYPAIR!);
const authority = kp(process.env.AUTHORITY_KEYPAIR!);
const so = readFileSync(process.env.SO!);
const HEADER = 37; // UpgradeableLoaderState::Buffer: tag u32 + Option<Pubkey>
const CHUNK = 900;

// Create the buffer when missing: system create (owner = loader) + InitializeBuffer (tag 0).
let info = await conn.getAccountInfo(buffer.publicKey);
if (!info) {
  const space = HEADER + so.length;
  const lamports = await conn.getMinimumBalanceForRentExemption(space);
  await sendAndConfirmTransaction(conn, new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: authority.publicKey, newAccountPubkey: buffer.publicKey, lamports, space, programId: LOADER }),
    new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: authority.publicKey, isSigner: false, isWritable: false }], data: Buffer.from([0, 0, 0, 0]) }),
  ), [authority, buffer]);
  info = await conn.getAccountInfo(buffer.publicKey);
  console.log(`created buffer ${buffer.publicKey.toBase58()} (${space} bytes)`);
}
if (info!.data.length - HEADER < so.length) throw new Error(`buffer too small: ${info!.data.length - HEADER} < ${so.length}`);

const onChain = info!.data.subarray(HEADER);
const todo: number[] = [];
for (let off = 0; off < so.length; off += CHUNK) {
  const want = so.subarray(off, off + CHUNK);
  if (!Buffer.from(onChain.subarray(off, off + want.length)).equals(want)) todo.push(off);
}
console.log(`${todo.length} of ${Math.ceil(so.length / CHUNK)} chunks to write`);

const write = async (off: number) => {
  const bytes = so.subarray(off, off + CHUNK);
  const data = Buffer.alloc(4 + 4 + 8 + bytes.length);
  data.writeUInt32LE(1, 0); // Write
  data.writeUInt32LE(off, 4);
  data.writeBigUInt64LE(BigInt(bytes.length), 8);
  bytes.copy(data, 16);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: authority.publicKey, isSigner: true, isWritable: false }], data }),
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    try { await sendAndConfirmTransaction(conn, tx, [authority], { commitment: "confirmed" }); return; }
    catch { await new Promise((r) => setTimeout(r, 1500)); }
  }
  throw new Error(`chunk at ${off} failed`);
};
// A few in flight at a time: the public devnet RPC rate-limits.
const PAR = Number(process.env.PARALLEL ?? 3);
for (let i = 0; i < todo.length; i += PAR) {
  await Promise.all(todo.slice(i, i + PAR).map(write));
  process.stdout.write(`\r${Math.min(i + PAR, todo.length)}/${todo.length}`);
}
console.log("\ndone");
