import { API_URL, CLUSTER, PRICES_URL, RELAYER_URL, PUBLIC_RPC_URL, requestJson } from "./backend.js";
import { authorizeSessionKey, createSessionKey, revokeSessionKey, secretKeyOf, withdraw } from "./tradrbotClient.js";

// AI agents: an agent key is an ordinary session key (open and close trades, never withdraw) that the wallet also
// labels as its agent in the indexer (POST /api/agents), so its trades count as the agent's. The message must match
// the indexer's agents rules byte for byte.
export const AGENT_MODELS = {
  claude: { name: "Claude", maker: "Anthropic", flag: "🇺🇸" },
  gpt: { name: "GPT", maker: "OpenAI", flag: "🇺🇸" },
  grok: { name: "Grok", maker: "xAI", flag: "🇺🇸" },
  gemini: { name: "Gemini", maker: "Google", flag: "🇺🇸" },
  deepseek: { name: "DeepSeek", maker: "DeepSeek", flag: "🇨🇳" },
  kimi: { name: "Kimi", maker: "Moonshot", flag: "🇨🇳" },
  qwen: { name: "Qwen", maker: "Alibaba", flag: "🇨🇳" },
  other: { name: "Custom bot", maker: "Your own", flag: "" },
};

export function agentMessage(wallet, key, model, name, issuedAt) {
  return [
    "TradrBot agent",
    `Wallet: ${wallet}`,
    `Agent key: ${key}`,
    `Model: ${model}`,
    `Name: ${name}`,
    `Issued: ${new Date(issuedAt * 1000).toISOString()}`,
    `Cluster: ${CLUSTER}`,
  ].join("\n");
}

export const fetchAgents = (wallet) => requestJson(`${API_URL}/api/agents/${wallet}`);

/** New agent: a fresh key, authorized and labelled. Returns its secret key, which is shown once and never stored. */
export async function createAgent({ config, wallet, model, name, onStatus }) {
  const key = await createSessionKey();
  onStatus?.("authorize");
  await authorizeSessionKey(config, wallet, key.address);
  onStatus?.("label");
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await wallet.signMessage(agentMessage(wallet.user, key.address, model, name, issuedAt));
  await requestJson(`${API_URL}/api/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: wallet.user, key: key.address, model, name, issuedAt, signature }),
  });
  return { privateKey: secretKeyOf(key), key: key.address };
}

/** Another 7 days for an existing agent key (the AI keeps the same key). */
export const renewAgent = ({ config, wallet, key }) => authorizeSessionKey(config, wallet, key);

/** Revokes the key on-chain at once (one wallet signature; TradrBot pays the fee). */
export const revokeAgent = ({ config, wallet, key }) => revokeSessionKey(config, wallet, key);

/** Setup snippets for the agent's AI. The service URLs are this app's, so a devnet build points to devnet. */
export function agentSetup({ privateKey, wallet }) {
  const env = {
    TRADRBOT_AGENT_KEY: privateKey,
    TRADRBOT_WALLET: wallet,
    TRADRBOT_RPC_URL: PUBLIC_RPC_URL,
    TRADRBOT_RELAYER_URL: RELAYER_URL,
    TRADRBOT_API_URL: API_URL,
    TRADRBOT_PRICES_URL: PRICES_URL,
  };
  const claudeCode = `claude mcp add tradrbot ${Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(" ")} -- npx -y tradrbot-mcp`;
  const desktop = JSON.stringify({ mcpServers: { tradrbot: { command: "npx", args: ["-y", "tradrbot-mcp"], env } } }, null, 2);
  const envFile = Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n");
  return { claudeCode, desktop, envFile };
}

// ---------------------------------------------------------------- hosted agents (TradrBot runs them)

export const fetchRunnerInfo = () => requestJson(`${API_URL}/api/runner/models`);
export const fetchHostedAgents = (wallet) => requestJson(`${API_URL}/api/runner/agents/${wallet}`);
const post = (path, body) => requestJson(`${API_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)) });

/** Launch: TradrBot makes the agent key; the wallet registers it on-chain with ONE signature (no SOL needed). */
export async function launchHostedAgent({ config, wallet, model, style, name, instructions, maxMargin, maxLeverage, maxDailyLoss }) {
  const { key } = await post("/api/runner/keys", { wallet: wallet.user });
  const { signature: tx } = await authorizeSessionKey(config, wallet, key);
  return post("/api/runner/launch", { wallet: wallet.user, key, model, style, name, instructions, maxMargin, maxLeverage, maxDailyLoss, tx });
}

export function controlMessage(wallet, key, action, issuedAt) {
  return ["TradrBot agent control", `Wallet: ${wallet}`, `Agent key: ${key}`, `Action: ${action}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`, `Cluster: ${CLUSTER}`].join("\n");
}

/** Pause, resume or stop a hosted agent (a free signature). */
export async function controlHostedAgent({ wallet, key, action }) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await wallet.signMessage(controlMessage(wallet.user, key, action, issuedAt));
  return post("/api/runner/control", { wallet: wallet.user, key, action, issuedAt, signature });
}

/** Buys a pack of trades: the pack price goes from the trading balance to the TradrBot treasury (one signature, no SOL). */
export async function buyTradePack({ config, wallet, key, treasury, usdg }) {
  const done = await withdraw(config, wallet, usdg, undefined, treasury);
  const tx = done?.signature;
  if (!tx) throw new Error("Payment sent, but no transaction to confirm. Refresh in a minute.");
  return post("/api/runner/credits", { wallet: wallet.user, key, tx });
}
