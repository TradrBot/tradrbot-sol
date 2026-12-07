/**
 * Devnet: moves test USDG from the funder's token account into the house pool (fund_pool).
 *
 *   FUNDER_KEYPAIR=~/.tradrbot/solana-devnet/admin.json AMOUNT=500000 pnpm tsx scripts/fund-pool.ts
 *
 * AMOUNT is whole USDG. Never on mainnet.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  address, appendTransactionMessageInstructions, assertIsTransactionWithBlockhashLifetime, createKeyPairSignerFromBytes,
  createSolanaRpc, createSolanaRpcSubscriptions, createTransactionMessage, getAddressEncoder, getProgramDerivedAddress,
  getSignatureFromTransaction, pipe, sendAndConfirmTransactionFactory, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
} from "@solana/kit";
import { fetchConfig, findConfigPda, getFundPoolInstructionAsync } from "../src/generated/index.ts";

if ((process.env.CLUSTER ?? "devnet") !== "devnet") throw new Error("fund-pool is for devnet only");
const rpcUrl = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const rpc = createSolanaRpc(rpcUrl);
const send = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(rpcUrl.replace(/^http/, "ws")) });

const file = (process.env.FUNDER_KEYPAIR ?? "").replace(/^~/, homedir());
if (!file) throw new Error("Set FUNDER_KEYPAIR");
const funder = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(file, "utf8"))));
const amount = BigInt(process.env.AMOUNT ?? "0") * 1_000_000n;
if (amount <= 0n) throw new Error("Set AMOUNT (whole USDG)");

const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const [configPda] = await findConfigPda();
const config = (await fetchConfig(rpc, configPda)).data;
const enc = getAddressEncoder();
const [funderToken] = await getProgramDerivedAddress({
  programAddress: ATA_PROGRAM,
  seeds: [enc.encode(funder.address), enc.encode(TOKEN_2022), enc.encode(config.collateralMint)],
});

const ix = await getFundPoolInstructionAsync({
  funder, funderToken, vault: config.vault, collateralMint: config.collateralMint, tokenProgram: TOKEN_2022, amount,
});
const { value: blockhash } = await rpc.getLatestBlockhash().send();
const tx = await signTransactionMessageWithSigners(pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayerSigner(funder, m),
  (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
  (m) => appendTransactionMessageInstructions([ix], m),
));
assertIsTransactionWithBlockhashLifetime(tx);
await send(tx, { commitment: "confirmed" });
console.log(`funded the pool with ${amount / 1_000_000n} USDG · ${getSignatureFromTransaction(tx)}`);
