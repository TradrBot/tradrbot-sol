import { useEffect, useState } from "react";
import { useFeatures } from "@/hooks/useFeatures";
import { isAddress } from "@/lib/dashboardData";

import { fetchBotByWallet } from "@/lib/tradrbotApi";

const FALLBACK = "/brand/tradrbot-128.png";
// One request per wallet per page load: the bot never changes once minted. A miss is retried after a minute, since
// the keeper mints a few seconds after the first deposit.
const cache = new Map();

function loadBot(address) {
  const key = address.toLowerCase();
  const hit = cache.get(key);
  if (hit && (hit.image || Date.now() - hit.at < 60_000)) return hit.promise;
  const promise = fetchBotByWallet(address)
    .then((bot) => ({ image: bot.image, id: bot.id, attributes: bot.metadata?.attributes ?? [] }))
    .catch(() => ({ image: null, id: null, attributes: [] }));
  cache.set(key, { at: Date.now(), promise, image: null });
  promise.then((bot) => cache.set(key, { at: Date.now(), promise, image: bot.image }));
  return promise;
}

/** Forget a wallet's cached miss (its bot was just minted) and tell every avatar to load it again. */
export function refreshBot(address) {
  cache.delete(address.toLowerCase());
  dispatchEvent(new CustomEvent("tb-bot-minted", { detail: address.toLowerCase() }));
}

/** The wallet's TradrBot NFT (image URL, id and traits with their rarity; nulls when it has none), loaded once. */
export function useBotImage(address) {
  const [bot, setBot] = useState({ address: null, image: null, id: null });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const onMint = (e) => { if (e.detail === address?.toLowerCase()) setVersion((v) => v + 1); };
    addEventListener("tb-bot-minted", onMint);
    return () => removeEventListener("tb-bot-minted", onMint);
  }, [address]);
  useEffect(() => {
    if (!address || !isAddress(address)) return undefined;
    let live = true;
    loadBot(address).then((b) => { if (live) setBot({ address, ...b }); });
    return () => { live = false; };
  }, [address, version]);
  return bot.address === address ? bot : { image: null, id: null, attributes: [] };
}

/**
 * The wallet's TradrBot NFT. While it has none: `fallback` if given (an initial, say), else the TradrBot logo.
 */
export default function BotAvatar({ address, className, alt = "", fallback }) {
  const shown = useBotImage(address);
  // NFTs keep minting while they're switched off; they just don't show until launch.
  const bot = useFeatures().nft ? shown : { image: null, id: null, attributes: [] };
  if (!bot.image && fallback) return fallback;
  return <BotImg bot={bot} className={className} alt={alt} />;
}

function BotImg({ bot, className, alt }) {
  const image = bot.image;
  return (
    <img
      className={`${className ?? ""}${image ? " is-nft" : ""}`}
      src={image ?? FALLBACK}
      alt={image ? `TradrBot #${bot.id}` : alt}
      onError={(e) => { if (e.currentTarget.src !== new URL(FALLBACK, location.href).href) e.currentTarget.src = FALLBACK; }}
    />
  );
}

