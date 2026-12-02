import { Bot } from "lucide-react";

import { AnthropicMark, OpenAIMark, GrokMark } from "@/components/brand/BrandMarks";

// Logos of the AI models an agent can run on. Claude, GPT and Grok are inline marks (they follow the text color);
// the others are the makers' own marks from LobeHub's icon set (MIT), in public/logos/models.
const INLINE = { claude: AnthropicMark, gpt: OpenAIMark, grok: GrokMark };
const FILES = { gemini: "gemini", deepseek: "deepseek", kimi: "kimi", qwen: "qwen" };

export default function ModelMark({ model, className = "" }) {
  const Inline = INLINE[model];
  if (Inline) return <Inline className={className} />;
  if (FILES[model]) return <img className={`tb-model-img is-${model} ${className}`} src={`/logos/models/${FILES[model]}.svg`} alt="" draggable={false} />;
  return <Bot className={className} />;
}
