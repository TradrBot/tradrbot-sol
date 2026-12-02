/**
 * One-time setup of a deployed program: config, markets and fees, with the EVM launch parameters.
 * Idempotent: skips what already exists. Devnet by default; mainnet only with CLUSTER=mainnet-beta.
 *
 *   ADMIN_KEYPAIR=~/.config/solana/tradrbot-admin.json RELAYER=… KEEPER=… TREASURY=… COLLATERAL_MINT=… \
 *     pnpm tsx scripts/setup.ts
 *
 * Roles (base58): RELAYER is the executor; KEEPER is guardian, market keeper, agent registrar and points
 * distributor; TREASURY receives the team's fees; ORACLE_SIGNER (optional) is the fair oracle's key (the address its
 * /health shows), which `post_price` checks. Hand the admin to a Squads multisig afterwards (propose_admin).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc, createSolanaRpcSubscriptions,
  createTransactionMessage, getSignatureFromTransaction, pipe, sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
  assertIsTransactionWithBlockhashLifetime, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction, type TransactionSigner,
} from "@solana/kit";
import {
  TRADRBOT_SOLANA_PROGRAM_ADDRESS, findConfigPda, findMarketPda, getInitializeInstructionAsync, getListMarketInstructionAsync, getSetAgentFeeInstructionAsync,
  getSetHoldFeeInstructionAsync, getSetRewardsParamsInstructionAsync, fetchConfig, getSetRoleInstructionAsync, Role,
} from "../src/generated/index.ts";

const CLUSTERS = { localnet: "http://127.0.0.1:8899", devnet: "https://api.devnet.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com" } as const;
const cluster = (process.env.CLUSTER ?? "devnet") as keyof typeof CLUSTERS;
const rpcUrl = process.env.RPC_URL ?? CLUSTERS[cluster];
const rpc = createSolanaRpc(rpcUrl);
const send = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(process.env.RPC_WS_URL ?? rpcUrl.replace(/^http/, "ws")) });

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`Set ${name}`);
  return v;
};
const keypairFile = env("ADMIN_KEYPAIR").replace(/^~/, homedir());
const admin = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(keypairFile, "utf8"))));
const relayer = address(env("RELAYER"));
const keeper = address(env("KEEPER"));
const treasury = address(env("TREASURY"));
const collateralMint = address(env("COLLATERAL_MINT"));
const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");
const tokenProgram = address(process.env.TOKEN_PROGRAM ?? TOKEN_2022); // USDG is Token-2022

const USD = 1_000_000n;
const WAD = 10n ** 18n;
const hex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const impact = (positionMultiplier: bigint) => ({ baseRate: WAD / 10n, rateMultiplier: 15_000n * WAD, positionMultiplier, referenceNotional: 100_000n * WAD });
// Conservative beta limits, as on Robinhood: small OI caps; the keeper scales the per-position cap with the pool.
const betaRisk = { minMargin: 10n * USD, minNotional: 20n * USD, longOiCap: 250_000n * USD, shortOiCap: 250_000n * USD, maxNotional: 25_000n * USD };
const market = (id: number, name: string, feed: string, positionMultiplier: bigint) => ({
  id, name, feedId: hex(feed), maxAge: 15,
  config: { maxLeverage: 1000, liqBufferBps: 5, maxConfBps: 20, maxPriceJumpBps: 0, maxNotional: 100_000n * USD, impact: impact(positionMultiplier) },
  risk: betaRisk,
});
// Pyth Core feed ids (same on every chain). SOL takes ETH's impact until it has its own calibration.
const MARKETS = [
  market(0, "BTC/USD", "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", (814_598n * WAD) / 1000n),
  market(1, "ETH/USD", "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", (483_979n * WAD) / 1000n),
  market(2, "SOL/USD", "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", (483_979n * WAD) / 1000n),
];

async function run(label: string, ixs: Instruction[], signer: TransactionSigner = admin) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  assertIsTransactionWithBlockhashLifetime(tx);
  await send(tx, { commitment: "confirmed" });
  console.log(`  ✓ ${label} · ${getSignatureFromTransaction(tx)}`);
}
const exists = async (a: Address) => (await rpc.getAccountInfo(a, { encoding: "base64" }).send()).value !== null;

console.log(`\n${cluster} · ${rpcUrl} · admin ${admin.address}`);
if (cluster === "mainnet-beta" && process.env.CONFIRM_MAINNET !== "yes") throw new Error("Mainnet needs CONFIRM_MAINNET=yes");

const [config] = await findConfigPda();
if (!(await exists(config))) {
  await run("initialize", [await getInitializeInstructionAsync({
    admin, collateralMint, tokenProgram,
    // initialize only accepts the program's upgrade authority (the deployer) as admin
    selfProgram: TRADRBOT_SOLANA_PROGRAM_ADDRESS,
    programData: (await getProgramDerivedAddress({ programAddress: LOADER, seeds: [getAddressEncoder().encode(TRADRBOT_SOLANA_PROGRAM_ADDRESS)] }))[0],
    executor: relayer, guardian: keeper, marketKeeper: keeper, agentRegistrar: keeper, devFeeRecipient: treasury, distributor: keeper,
    fees: { winFeeBps: 200, lossFeeBps: 200, liqFeeBps: 200 },
    limits: { deadbandDivisor: 50_000, intentTtl: 3_600, escapeDelay: 86_400, priceJumpWindow: 60, minDeposit: 10n * USD, minWithdraw: 10n * USD, activationFee: USD, stakerRewardCap: 5_000_000n * USD },
  })]);
  await run("fees: hold 24 bps/day, agents 3%, points share 20%", [
    await getSetHoldFeeInstructionAsync({ admin, bpsPerDay: 24 }),
    await getSetAgentFeeInstructionAsync({ admin, bps: 300 }),
    await getSetRewardsParamsInstructionAsync({ admin, shareBps: 2_000, roundLength: 7 * 86_400 }),
  ]);
} else console.log(`  = config ${config}`);

for (const m of MARKETS) {
  const [pda] = await findMarketPda({ id: m.id });
  if (await exists(pda)) { console.log(`  = ${m.name} ${pda}`); continue; }
  await run(`list ${m.name}`, [await getListMarketInstructionAsync({ admin, id: m.id, feedId: m.feedId, maxAge: m.maxAge, configArg: m.config, risk: m.risk })]);
}

// The fair oracle's signing key (a fresh key per cluster: devnet and mainnet share the program id).
if (process.env.ORACLE_SIGNER) {
  const signer = address(process.env.ORACLE_SIGNER);
  if ((await fetchConfig(rpc, config)).data.oracleSigner === signer) console.log(`  = oracle signer ${signer}`);
  else await run(`oracle signer ${signer}`, [await getSetRoleInstructionAsync({ admin, role: Role.OracleSigner, account: signer })]);
}
