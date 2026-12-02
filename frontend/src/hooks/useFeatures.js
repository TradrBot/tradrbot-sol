import { usePolledData } from "./useBackendAccount";
import { fetchFeatures } from "@/lib/tradrbotApi";

// Launch switches from the backend (GET /api/features): referrals, NFTs and agents turn on a few days apart.
// Until the answer arrives everything reads as off, so nothing flashes and then disappears.
const OFF = { referrals: false, nft: false, agents: false };

export function useFeatures() {
  const { data } = usePolledData("features", fetchFeatures, 60_000);
  return { ...OFF, ...(data ?? {}) };
}
