import z from "zod";
import type { ToolCall } from "@/core/messages";
import { browserMutations, browserTabIdSchema } from "@/core/taskCheckpoint";

export type BrowserMutation = (typeof browserMutations)[number];

export function isBrowserMutation(
  toolName: string,
): toolName is BrowserMutation {
  return browserMutations.some((name) => name === toolName);
}

const tabTarget = z.object({ tabId: browserTabIdSchema });

export function browserTabId(call: ToolCall): string | undefined {
  try {
    const args =
      typeof call.args === "string" ? JSON.parse(call.args) : call.args;
    return tabTarget.safeParse(args).data?.tabId;
  } catch {
    return undefined;
  }
}
