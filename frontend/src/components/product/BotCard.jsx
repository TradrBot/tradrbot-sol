import { useEffect, useState } from "react";
import { useFeatures } from "@/hooks/useFeatures";
import { createPortal } from "react-dom";
import { Sparkles, X } from "lucide-react";

import { useBotImage } from "./BotAvatar";

// The rarer, the higher. The bot's overall rarity is its rarest piece; the score adds every piece up.
const RANK = { Common: 1, Rare: 2, Epic: 3, Legendary: 4 };
const topRarity = (traits) => traits.reduce((best, t) => (RANK[t.rarity] > RANK[best] ? t.rarity : best), "Common");

/**
 * "View NFT" on a profile: opens the wallet's TradrBot big, with every trait and how rare it is. Nothing while the
 * wallet has no bot yet.
 */
export default function NftButton({ address, mine = false }) {
  const bot = useBotImage(address);
  const { nft } = useFeatures();
  const [open, setOpen] = useState(false);
  if (!nft || !bot.image) return null;
  const top = topRarity(bot.attributes ?? []);
  return (
    <>
      <button type="button" className="tb-nft-btn" onClick={() => setOpen(true)}>
        <Sparkles size={14} /> {mine ? "My NFT" : "View NFT"}
        <em className={`tb-rarity is-${top.toLowerCase()}`}>{top}</em>
      </button>
      {open && <NftSheet bot={bot} mine={mine} onClose={() => setOpen(false)} />}
    </>
  );
}

function NftSheet({ bot, mine, onClose }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);
  const traits = bot.attributes ?? [];
  const top = topRarity(traits);
  const score = traits.reduce((s, t) => s + (RANK[t.rarity] ?? 1), 0);
  const rare = traits.filter((t) => RANK[t.rarity] > 1).length;
  return createPortal(
    <div className="tb-invite-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <section className={`tb-botcard is-${top.toLowerCase()}`} role="dialog" aria-modal="true" aria-label={`TradrBot #${bot.id}`}>
        <button type="button" className="tb-botcard-close" aria-label="Close" onClick={onClose}><X size={18} /></button>
        <div className="tb-botcard-art">
          <img src={bot.image} alt={`TradrBot #${bot.id}`} />
          <span className={`tb-rarity is-${top.toLowerCase()}`}>{top}</span>
        </div>
        <div className="tb-botcard-body">
          <span className="tb-pill">{mine ? "Your TradrBot" : "TradrBot"} · Season 1</span>
          <h2>TradrBot #{bot.id}</h2>
          <p className="tb-botcard-sum">{rare ? `${rare} rare ${rare === 1 ? "trait" : "traits"}` : "All common traits"} · rarity score {score}</p>
          <ul className="tb-botcard-traits">
            {traits.map((t) => (
              <li key={t.trait_type}>
                <span>{t.trait_type}</span>
                <b>{t.value}</b>
                <em className={`tb-rarity is-${(t.rarity ?? "Common").toLowerCase()}`}>{t.rarity ?? "Common"}</em>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </div>,
    document.body,
  );
}
