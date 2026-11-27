import type { AssistantMessage } from "@/core/messages";

export const messageBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value));

export function browserData(label: string, data: unknown): AssistantMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text: `[${label}]\n${JSON.stringify(data)}\n[End browser data]`,
      },
    ],
  };
}
