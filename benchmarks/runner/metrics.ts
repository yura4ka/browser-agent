import type { AgentEvent } from "@/agent/types";
import { type AgentSession, EMPTY_AGENT_CONTEXT } from "@/core/session";

export function extractFinalAssistantText(
  events: AgentEvent[],
): string | undefined {
  const chunks: string[] = [];
  for (const event of events) {
    // Tool calls are emitted after the assistant text for that turn.
    if (event.type === "tool-call") chunks.length = 0;
    if (event.type === "assistant-text") chunks.push(event.text);
  }

  return chunks.join("").trim() || undefined;
}

export function summarizeMetrics(
  events: AgentEvent[],
  sessions: Pick<AgentSession, "usage" | "context">[] = [],
) {
  const toolResults = events.filter((event) => event.type === "tool-result");
  const eventCounts: Record<string, number> = {};
  const toolCallCountsByName: Record<string, number> = {};
  const navigateTool = "browser_navigate";
  const screenshotTool = "browser_screenshot";
  const htmlTool = "browser_get_html_content";
  const ariaTool = "browser_get_aria_snapshot";

  for (const event of events) {
    eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;

    if (event.type === "tool-call") {
      toolCallCountsByName[event.call.toolName] =
        (toolCallCountsByName[event.call.toolName] ?? 0) + 1;
    }
  }

  const usage = { ...EMPTY_AGENT_CONTEXT, costUsd: 0 };
  const context = { ...EMPTY_AGENT_CONTEXT };
  for (const session of sessions) {
    usage.inputTokens += session.usage.inputTokens;
    usage.outputTokens += session.usage.outputTokens;
    usage.totalTokens += session.usage.totalTokens;
    usage.costUsd += session.usage.cost;

    context.inputTokens += session.context.inputTokens;
    context.outputTokens += session.context.outputTokens;
    context.totalTokens += session.context.totalTokens;
  }

  return {
    toolCallCount: events.filter((event) => event.type === "tool-call").length,
    failedToolCallCount: toolResults.filter((event) => !event.result.ok).length,
    navigationAttemptCount: toolCallCountsByName[navigateTool] ?? 0,
    screenshotCount: toolCallCountsByName[screenshotTool] ?? 0,
    htmlReadCount: toolCallCountsByName[htmlTool] ?? 0,
    ariaSnapshotCount: toolCallCountsByName[ariaTool] ?? 0,
    eventCounts,
    toolCallCountsByName,
    usage,
    context,
  };
}
