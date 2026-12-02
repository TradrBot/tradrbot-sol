/**
 * TradrBot bots: a Metaplex Core collection, one bot per activated wallet (a first deposit paid the activation fee).
 * The keeper is the collection's update authority and mints; traits are rolled off-chain with the season table and
 * written, with the wallet they were minted to, to the asset's Attributes plugin with no authority (immutable).
 * The collection carries a PermanentFreezeDelegate (frozen) owned by the team: every bot is soulbound until the team
 * unfreezes the collection. Image and metadata are served by the indexer (`/api/nft/:asset`).
 *
 * Who still needs a bot is read from the chain (activated `UserAccount`s vs. the collection's `minted_to` attributes),
 * so the backfill and restarts are the same code.
 */
import { create, createCollection, fetchAssetsByCollection, fetchCollection, mplCore } from "@metaplex-foundation/mpl-core";
import { generateSigner, keypairIdentity, publicKey, type Umi } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import type { Address } from "@solana/kit";

import { safeError } from "../shared/process.js";
import { LAYERS, rollTraits } from "../shared/nft-traits.js";
import { activatedUsers, type Connection } from "../shared/solana.js";

export const SEASON = "1";

export function umiFor(rpcUrl: string, secret: Uint8Array): Umi {
  const umi = createUmi(rpcUrl, "confirmed").use(mplCore());
  return umi.use(keypairIdentity(umi.eddsa.createKeypairFromSecretKey(secret)));
}

/** One-time setup: the collection, frozen for good until `freezeAuthority` (the team) lifts it. */
export async function createBotCollection(umi: Umi, o: { name: string; uri: string; freezeAuthority: string }) {
  const collection = generateSigner(umi);
  await createCollection(umi, {
    collection,
    name: o.name,
    uri: o.uri,
    plugins: [{ type: "PermanentFreezeDelegate", frozen: true, authority: { type: "Address", address: publicKey(o.freezeAuthority) } }],
  }).sendAndConfirm(umi);
  return collection.publicKey;
}

export function createNftMinter(o: { conn: Connection; umi: Umi; collection: string; publicUrl: string; maxPerTick: number; log: (m: string) => void }) {
  const collection = publicKey(o.collection);
  let minted: Set<string> | undefined;
  let count = 0;
  let pending = 0;
  let lastMint: { at: string; to: string; asset: string } | undefined;

  async function mintedTo(): Promise<Set<string>> {
    const assets = await fetchAssetsByCollection(o.umi, collection, { skipDerivePlugins: true });
    return new Set(assets.flatMap((a) => a.attributes?.attributeList.filter((x) => x.key === "minted_to").map((x) => x.value) ?? []));
  }

  async function mint(owner: Address) {
    const traits = rollTraits();
    const col = await fetchCollection(o.umi, collection);
    const asset = generateSigner(o.umi);
    await create(o.umi, {
      asset,
      collection: col,
      owner: publicKey(owner),
      name: `TradrBot #${col.numMinted + 1}`,
      uri: `${o.publicUrl}/api/nft/${asset.publicKey}`,
      plugins: [
        {
          type: "Attributes",
          authority: { type: "None" },
          attributeList: [...LAYERS.map((l, i) => ({ key: l.key, value: String(traits[i]) })), { key: "minted_to", value: owner }, { key: "season", value: SEASON }],
        },
      ],
    }).sendAndConfirm(o.umi);
    count++;
    lastMint = { at: new Date().toISOString(), to: owner, asset: asset.publicKey };
    o.log(`bot ${asset.publicKey} → ${owner} · traits ${traits.join(",")}`);
  }

  return {
    async tick() {
      minted ??= await mintedTo();
      const todo = (await activatedUsers(o.conn.rpc)).map((u) => u.data.owner).filter((w) => !minted!.has(w));
      pending = todo.length;
      for (const owner of todo.slice(0, o.maxPerTick)) {
        try {
          await mint(owner);
          minted.add(owner);
          pending--;
        } catch (e) {
          o.log(`mint for ${owner}: ${safeError(e)}`);
          minted = undefined; // re-read the collection before retrying: the mint may have landed
          return;
        }
      }
    },
    status: () => ({ collection: o.collection, minted: count, pending, lastMint: lastMint ?? null }),
  };
}
