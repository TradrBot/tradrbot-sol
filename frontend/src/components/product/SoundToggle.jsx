import { useEffect, useState } from "react";
import { Volume2, VolumeX } from "lucide-react";
import { isMuted, onMutedChange, setMuted, sfx } from "@/lib/sfx";

/** App-wide sound switch (same setting as the NFT reveal's speaker). */
export default function SoundToggle() {
  const [muted, setState] = useState(isMuted);
  useEffect(() => onMutedChange(setState), []);
  return (
    <button type="button" className="dream-theme-toggle" data-silent aria-label="Sounds" aria-pressed={!muted} title={muted ? "Turn sounds on" : "Turn sounds off"}
      onClick={() => { setMuted(!muted); if (muted) sfx.toggle(true); }}>
      {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
    </button>
  );
}
