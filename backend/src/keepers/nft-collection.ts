/**
 * One-time setup of the bots' collection: `SERVICE=nft-collection pnpm start`. The keeper wallet becomes its update
 * authority (it mints); NFT_FREEZE_AUTHORITY (the team multisig) owns the permanent freeze that keeps bots soulbound.
 * Prints the address to put in NFT_COLLECTION.
 */
import { env } from "../shared/config.js";
import { connect, loadKeypair } from "../shared/solana.js";
import { createBotCollection, SEASON, umiFor } from "./nft.js";

export async function createCollectionCli() {
  const { secret } = await loadKeypair("KEEPER_KEYPAIR");
  const publicUrl = env("PUBLIC_API_URL").replace(/\/$/, "");
  const collection = await createBotCollection(umiFor(connect().rpcUrl, secret), {
    name: `TradrBot Season ${SEASON}`,
    uri: `${publicUrl}/api/nft-art/table.json`,
    freezeAuthority: env("NFT_FREEZE_AUTHORITY"),
  });
  console.log(`NFT_COLLECTION=${collection}`);
}
