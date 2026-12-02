/**
 * Localnet only: a test USDG mint (Token-2022, 6 decimals, FAUCET_KEYPAIR as mint authority) and the program's
 * `initialize` with the relayer as executor and the keeper in every keeper role. Needs a validator started with
 * `--upgradeable-program <program id> <.so> <ADMIN_KEYPAIR's address>` (initialize checks the upgrade authority).
 *   SERVICE=setup-localnet pnpm start
 * Prints the env lines to add. Markets need Pyth accounts and are not listed here.
 */
import { address, generateKeyPairSigner, getAddressEncoder, getProgramDerivedAddress, lamports } from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import { getInitializeMint2Instruction, getMintSize, TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { getInitializeInstructionAsync } from "@tradrbot/solana-client";

import { cluster, programId } from "../shared/config.js";
import { connect, createSender, loadKeypair } from "../shared/solana.js";

const BPF_UPGRADEABLE_LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");

export async function setupLocalnet() {
  if (cluster() !== "localnet") throw new Error("setup-localnet runs only with CLUSTER=localnet");
  const conn = connect();
  const { signer: admin } = await loadKeypair("ADMIN_KEYPAIR");
  const { signer: relayer } = await loadKeypair("RELAYER_KEYPAIR");
  const { signer: keeper } = await loadKeypair("KEEPER_KEYPAIR");
  const { signer: faucet } = await loadKeypair("FAUCET_KEYPAIR");
  for (const who of new Set([admin.address, relayer.address, keeper.address, faucet.address])) {
    await conn.rpc.requestAirdrop(who, lamports(10_000_000_000n)).send();
  }
  await new Promise((r) => setTimeout(r, 2_000));

  const mint = await generateKeyPairSigner();
  const space = BigInt(getMintSize());
  const rent = await conn.rpc.getMinimumBalanceForRentExemption(space).send();
  await createSender(conn, faucet)([
    getCreateAccountInstruction({ payer: faucet, newAccount: mint, lamports: rent, space, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    getInitializeMint2Instruction({ mint: mint.address, decimals: 6, mintAuthority: faucet.address }),
  ]);

  const [programData] = await getProgramDerivedAddress({ programAddress: BPF_UPGRADEABLE_LOADER, seeds: [getAddressEncoder().encode(programId())] });
  const init = await getInitializeInstructionAsync(
    {
      admin,
      program: programId(),
      programData,
      collateralMint: mint.address,
      tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
      executor: relayer.address,
      guardian: admin.address,
      marketKeeper: keeper.address,
      agentRegistrar: admin.address,
      devFeeRecipient: admin.address,
      distributor: keeper.address,
      fees: { winFeeBps: 500, lossFeeBps: 500, liqFeeBps: 500 },
      limits: { deadbandDivisor: 50_000, intentTtl: 120, escapeDelay: 86_400, priceJumpWindow: 60, minDeposit: 1_000_000n, minWithdraw: 1_000_000n, activationFee: 1_000_000n, stakerRewardCap: 1_000_000_000_000n },
    },
    { programAddress: programId() },
  );
  await createSender(conn, admin)([init]);
  console.log(`FAUCET_MINT=${mint.address}`);
}
