// Mainnet is invite-only during the beta: one code per ambassador. Only SHA-256 hashes live in the bundle; the
// codes themselves are handed out by the team. The public testnet needs none. This is a front-end gate (the relayer
// does not check it): enough to keep the beta to invited people, not a security boundary.
import { TESTNET } from "./backend.js";

const HASHES = {
  "c8f460e5e594b41098c72ac351fe6daa1377bd9fae7d71c9d2250505a02b12e3": "A01",
  "fb053a8989067d8ad2efc15e5bf9dc734fc7fdf6e107d1940cc2d40272b713ee": "A02",
  "6ccdd98a2d20480e8f663689eb346e164800bc87558e66c8a4e5256f0c10bbf6": "A03",
  "cc3b5a4ae0c5af698ac052f17a7ef0dbb75c6d4145a3abe670cc078ed67a37cc": "A04",
  "10bbe66fd71a78282958758c97fd273a00244d1c8e5e99595d63b3e17aae2a74": "A05",
  "f13908dbeb6059d5fd54683dde09eeb16b6344ab66c1f50b170183fd459ebdab": "A06",
  "efd6e59183710e84cf4743589d825edc3f302f589ad80193277bd905de55dc0c": "A07",
  "4f444c5d2b8652b0a108d4ed163eb3c0ad7daa0eb266eaf496dea832ab367f49": "A08",
  "480198ddd8c084e31856305a9ec00405f7698a12d2f6d18e5520430314929857": "A09",
  "9bc52b46a5c090bca3c2b202e04951587e871f0d1d93ce183ce1471cbf881ed9": "A10",
  "8c17e8c0fe82782498a8860f32ce9b71a09b13d12e3d53f4245231761dd6fe31": "A11",
  "eb6942de28afbd53527fb63583d9a996c959a393595b9afb9b5629ffcf443c3a": "A12",
};
const KEY = "tb.access.v1";

export const ACCESS_GATED = !TESTNET && import.meta.env?.VITE_ACCESS_OPEN !== "1";
export const TESTNET_URL = "https://testnet.tradrbot.com/trade";

async function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const normalize = (code) => code.trim().toUpperCase().replace(/^TB(?!-)/, "TB-");

/** The ambassador tag ("A01"…) when the code is valid, else null. Remembered in this browser. */
export async function redeemAccessCode(code) {
  const tag = HASHES[await sha256(normalize(code))] ?? null;
  if (tag) {
    try { localStorage.setItem(KEY, tag); } catch { /* private mode: asks again next visit */ }
  }
  return tag;
}

export function hasAccess() {
  if (!ACCESS_GATED) return true;
  try { return Object.values(HASHES).includes(localStorage.getItem(KEY)); } catch { return false; }
}

/** ?code=… in the URL (an ambassador's link): unlocks and is removed from the address bar. */
export async function captureAccessCode() {
  try {
    const url = new URL(location.href);
    const code = url.searchParams.get("code");
    if (!code) return false;
    url.searchParams.delete("code");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    return !!(await redeemAccessCode(code));
  } catch {
    return false;
  }
}
