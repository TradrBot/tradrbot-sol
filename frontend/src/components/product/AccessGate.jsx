import { useEffect, useState } from "react";
import { useLocation } from "@tanstack/react-router";

import { ACCESS_GATED, TESTNET_URL, captureAccessCode, hasAccess, redeemAccessCode } from "@/lib/accessCodes";

// Pages anyone can read without a code: the landing, docs, terms and proof of reserves.
const PUBLIC = [/^\/$/, /^\/(help|docs|terms|privacy|house|por)\/?$/, /^\/u\//];

/** Mainnet beta: the app asks for an invite code first. The public testnet never shows this. */
export default function AccessGate({ children }) {
  const { pathname } = useLocation();
  const [open, setOpen] = useState(hasAccess);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!ACCESS_GATED || open) return;
    captureAccessCode().then((ok) => ok && setOpen(true));
  }, [open]);

  if (!ACCESS_GATED || open || PUBLIC.some((re) => re.test(pathname))) return children;

  const submit = async (e) => {
    e.preventDefault();
    if (!code.trim()) return;
    setBusy(true);
    setError("");
    const tag = await redeemAccessCode(code);
    setBusy(false);
    if (tag) setOpen(true);
    else setError("That code doesn't work. Check it with whoever invited you.");
  };

  return (
    <main className="tb-gate">
      <form className="tb-gate-card" onSubmit={submit}>
        <img src="/brand/tradrbot-128.png" alt="" className="tb-gate-bot" />
        <span className="tb-gate-tag">Mainnet beta · invite only</span>
        <h1>Got an invite code?</h1>
        <p>TradrBot mainnet is open to invited traders while we're in beta.</p>
        <input
          autoFocus
          value={code}
          onChange={(e) => { setCode(e.target.value); setError(""); }}
          placeholder="TB-XXXXXX"
          aria-label="Invite code"
          autoCapitalize="characters"
          spellCheck={false}
        />
        {error && <p className="tb-gate-error" role="alert">{error}</p>}
        <button type="submit" className="tb-gate-go" disabled={busy || !code.trim()}>{busy ? "Checking…" : "Enter"}</button>
        <a className="tb-gate-alt" href={TESTNET_URL}>No code? Try the public testnet: free test USDG →</a>
      </form>
    </main>
  );
}
