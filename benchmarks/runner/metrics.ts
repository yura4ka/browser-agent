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
  const toolCallCountsByName = new Map<string, number>();

  for (const event of events) {
    eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;

    if (event.type === "tool-call") {
      const { toolName } = event.call;
      toolCallCountsByName.set(
        toolName,
        (toolCallCountsByName.get(toolName) ?? 0) + 1,
      );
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
    toolCallCount: eventCounts["tool-call"] ?? 0,
    failedToolCallCount: toolResults.filter((event) => !event.result.ok).length,
    eventCounts,
    toolCallCountsByName: Object.fromEntries(toolCallCountsByName),
    usage,
    context,
  };
}
