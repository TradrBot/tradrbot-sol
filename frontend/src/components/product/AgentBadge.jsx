import ModelMark from "./ModelMark";
import { useTradingSession } from "@/hooks/useTradingSession";
import { usePolledData } from "@/hooks/useBackendAccount";
import { fetchAgents } from "@/lib/agents";


/** The connected wallet's agents by key (lowercase) → { name, model }, to tell which trades an agent made. */
export function useAgentKeys() {
  const { account } = useTradingSession();
  const user = account.protocol?.wallet;
  const { data } = usePolledData(user ? `agents:${user.toLowerCase()}` : null, () => fetchAgents(user), 30_000);
  return new Map((data?.agents ?? []).map((a) => [a.key, { name: a.name, model: a.model }]));
}

/** "🤖 Kimi K3.1 Pro" next to a trade the agent opened; nothing for the owner's own trades. */
export function AgentBadge({ signer, agents }) {
  const a = signer ? agents.get(signer) : null;
  if (!a) return null;
  return (
    <span className="tb-agent-badge" title={`Opened by your agent ${a.name}`}>
      <ModelMark model={a.model} />
      {a.name}
    </span>
  );
}
