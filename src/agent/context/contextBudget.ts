import type { CanonicalMessage } from "@/core/messages";
import { messageBytes } from "./projectedMessages";

const fallbackContextTokens = 16_384;

export function inputTokenBudget(contextLength?: number, toolTokens = 0) {
  const context =
    contextLength && contextLength > 0 ? contextLength : fallbackContextTokens;
  const reply = Math.min(8192, Math.ceil(context * 0.25));
  return context - reply - toolTokens - 256;
}

// A conservative estimate, not a model tokenizer. Count image input separately
// from its base64 transport size and leave headroom for provider framing.
export function estimatedTokens(messages: readonly CanonicalMessage[]) {
  return messages.reduce((total, message) => {
    if (message.role === "system")
      return total + Math.ceil(messageBytes(message) / 2) + 8;

    let images = 0;
    const content = message.content.map((part) => {
      if (part.type !== "image") return part;
      images++;
      return { type: "image" };
    });
    return (
      total +
      Math.ceil(messageBytes({ ...message, content }) / 2) +
      8 +
      images * 2048
    );
  }, 0);
}
