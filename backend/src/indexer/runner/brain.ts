/**
 * A hosted agent's decision: one model call through OpenRouter with the market, the account and the owner's strategy;
 * the model answers by calling exactly one tool (open_position, close_position or hold). Limits are enforced by the
 * runner afterwards, never left to the model.
 */
export const MODELS: Record<string, { id: string; label: string; maker: string; country: "us" | "cn" }> = {
  claude: { id: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5", maker: "Anthropic", country: "us" },
  gpt: { id: "openai/gpt-6.2-sol", label: "GPT 6.2", maker: "OpenAI", country: "us" },
  grok: { id: "x-ai/grok-4.7", label: "Grok 4.7", maker: "xAI", country: "us" },
  gemini: { id: "google/gemini-4-neon", label: "Gemini 4", maker: "Google", country: "us" },
  deepseek: { id: "deepseek/deepseek-v4-pro-0813", label: "DeepSeek V4 Pro", maker: "DeepSeek", country: "cn" },
  kimi: { id: "moonshotai/kimi-k3.1-pro", label: "Kimi K3.1 Pro", maker: "Moonshot", country: "cn" },
  qwen: { id: "qwen/qwen3.8-max-0902", label: "Qwen 3.8 Max", maker: "Alibaba", country: "cn" },
};

/** Risk levels: what the owner picks besides the amount per trade. Each sets the leverage cap. */
export const STYLES: Record<string, { label: string; maxLeverage: number; text: string }> = {
  safe: { label: "Safe", maxLeverage: 5, text: "Low risk: trade only clear setups, low leverage, cut losers quickly, take profits early. Holding cash is fine." },
  balanced: { label: "Balanced", maxLeverage: 25, text: "Balanced: follow clear trends on BTC and ETH with medium leverage, exit when the move fades." },
  aggressive: { label: "Aggressive", maxLeverage: 100, text: "Aggressive: high leverage on strong momentum, quick in and out." },
  degen: { label: "Degen", maxLeverage: 1000, text: "Degen: maximum leverage, chase volatility, very short holds. Liquidations are part of the game." },
};
// Earlier style ids, for agents launched before the risk levels.
const LEGACY: Record<string, string> = { conservative: "safe", momentum: "balanced", contrarian: "balanced" };
export const styleOf = (id: string) => STYLES[id] ?? STYLES[LEGACY[id] ?? "balanced"]!;

const TOOLS = [
  { type: "function", function: { name: "open_position", description: "Open a long or short perpetual position. Margin is in USDG; position size = margin × leverage.",
    parameters: { type: "object", properties: {
      market: { type: "string", enum: ["BTC", "ETH"] }, side: { type: "string", enum: ["long", "short"] },
      marginUsdg: { type: "number" }, leverage: { type: "integer" }, reason: { type: "string", description: "One or two sentences: why this trade, in plain English." } },
      required: ["market", "side", "marginUsdg", "leverage", "reason"] } } },
  { type: "function", function: { name: "close_position", description: "Close one of your open positions.",
    parameters: { type: "object", properties: { positionId: { type: "string" }, reason: { type: "string" } }, required: ["positionId", "reason"] } } },
  { type: "function", function: { name: "hold", description: "Do nothing this round.",
    parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] } } },
];

export type Decision =
  | { action: "open"; market: "BTC" | "ETH"; side: "long" | "short"; marginUsdg: number; leverage: number; reason: string }
  | { action: "close"; positionId: string; reason: string }
  | { action: "hold"; reason: string };

export type Context = {
  name: string;
  style: string;
  instructions: string;
  limits: { maxMarginUsdg: number; maxLeverage: number; maxOpenPositions: number; minPositionUsdg: number };
  state: unknown; // markets, account, recent decisions (JSON)
};

function system(c: Context) {
  const style = styleOf(c.style).text;
  return [
    `You are "${c.name}", an autonomous trading agent running inside TradrBot, a perpetual futures exchange on Solana.`,
    "The account owner launched you and authorized you to trade their account on your own, with an agent session key that can open and close positions but never withdraw.",
    "Every round you receive the markets, the account and your recent decisions. Act by calling exactly one tool: open_position, close_position or hold. The owner is not watching each round, so never ask for confirmation.",
    "How the exchange works: collateral is USDG (a dollar stablecoin). Position size = margin × leverage. A position is liquidated, losing its whole margin, when the price moves against it by about 1/leverage (0.1% at 1000x, 2% at 50x). Closes pay a small fee; no entry or funding fees. Every closed position earns points, full points after 5 minutes open.",
    `Limits (enforced by the platform, requests above them are cut down): at most ${c.limits.maxMarginUsdg} USDG margin per trade, at most ${c.limits.maxLeverage}x leverage, at most ${c.limits.maxOpenPositions} open position(s). Every position must be at least ${c.limits.minPositionUsdg} USDG in size (margin × leverage), so leverage must be at least ${c.limits.minPositionUsdg} / margin.`,
    `Owner's style: ${style}`,
    c.instructions ? `Owner's instructions: ${c.instructions}` : "",
  ].filter(Boolean).join("\n");
}

export async function decide(apiKey: string, model: string, c: Context): Promise<{ decision: Decision; cost: number | null; raw: string }> {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "x-title": "TradrBot" },
    body: JSON.stringify({
      model: MODELS[model]?.id ?? model,
      messages: [{ role: "system", content: system(c) }, { role: "user", content: JSON.stringify(c.state) }],
      tools: TOOLS,
      // "auto": some models reject a forced tool choice; the prompt asks for exactly one call, and no call means hold.
      tool_choice: "auto",
      max_tokens: 1500,
      usage: { include: true },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string }; choices?: { message?: { content?: string; tool_calls?: { function: { name: string; arguments: string } }[] } }[]; usage?: { cost?: number } };
  if (!res.ok || !body.choices) throw new Error(`model error: ${body.error?.message ?? res.status}`);
  const msg = body.choices[0]?.message ?? {};
  const call = msg.tool_calls?.[0];
  const cost = body.usage?.cost ?? null;
  if (!call) return { decision: { action: "hold", reason: (msg.content || "No action").slice(0, 400) }, cost, raw: msg.content ?? "" };
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {
    // malformed arguments: treated as hold below
  }
  const reason = String(args.reason ?? "").slice(0, 500);
  if (call.function.name === "open_position") {
    return { decision: { action: "open", market: args.market === "ETH" ? "ETH" : "BTC", side: args.side === "short" ? "short" : "long", marginUsdg: Number(args.marginUsdg), leverage: Math.round(Number(args.leverage)), reason }, cost, raw: call.function.arguments };
  }
  if (call.function.name === "close_position") return { decision: { action: "close", positionId: String(args.positionId ?? ""), reason }, cost, raw: call.function.arguments };
  return { decision: { action: "hold", reason: reason || "Hold" }, cost, raw: call.function.arguments };
}
