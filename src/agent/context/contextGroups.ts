import type { ZodType } from "zod";
import type {
  AssistantMessage,
  CanonicalMessage,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import { Result } from "@/core/Result";
import type {
  BrowserEvidence,
  ObservationState,
} from "@/services/browser/evidence";
import {
  elementTargetArgsSchema,
  findElementsArgsSchema,
  observationArgsSchema,
  screenshotOptionsSchema,
} from "@/tools/tools/browser/schemas";
import { isBrowserMutation } from "../browserToolCalls";

export type Batch = {
  message: UserMessage | AssistantMessage;
  results: ToolResultMessage[];
};

const observations = new Set([
  "getAriaSnapshot",
  "findElements",
  "getTextContent",
  "inspectElement",
  "screenshot",
  "listTabs",
]);

type TabReplayArgs = { tabId: string; snapshotId?: string; text?: string };

const tabReplaySchemas = new Map<string, ZodType<TabReplayArgs>>([
  ["getAriaSnapshot", observationArgsSchema],
  ["findElements", findElementsArgsSchema],
  ["getTextContent", elementTargetArgsSchema],
  ["inspectElement", elementTargetArgsSchema],
  ["screenshot", screenshotOptionsSchema],
]);

export function isBrowserCall(name: string) {
  return (
    observations.has(name) ||
    isBrowserMutation(name) ||
    name === "newTab" ||
    name === "getNavigationPolicy"
  );
}

export function completeBatches(
  messages: readonly CanonicalMessage[],
): Batch[] {
  const output: Batch[] = [];

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant" && message.role !== "user") continue;

    const calls = message.role === "assistant" ? message.toolCalls : undefined;
    if (!calls?.length) {
      output.push({ message, results: [] });
      continue;
    }

    const expected = new Map(calls.map((call) => [call.callId, call.toolName]));
    const results = new Map<string, ToolResultMessage>();
    let duplicate = false;
    let result = messages[index + 1];

    while (result?.role === "tool") {
      index++;
      if (expected.get(result.toolCallId) === result.toolName) {
        duplicate ||= results.has(result.toolCallId);
        results.set(result.toolCallId, result);
      } else duplicate = true;
      result = messages[index + 1];
    }

    if (
      expected.size !== calls.length ||
      results.size !== calls.length ||
      duplicate
    )
      continue;

    output.push({
      message,
      results: calls.flatMap((call) => {
        const match = results.get(call.callId);
        return match ? [match] : [];
      }),
    });
  }

  return output;
}

export function isLiveEvidence(
  evidence: BrowserEvidence,
  lookup: (tabId: string) => ObservationState | undefined,
): boolean {
  if (evidence.purpose === "tabs")
    return evidence.tabIds.every((tabId) => !!lookup(tabId));
  if (evidence.purpose === "navigation" || evidence.purpose === "search-miss")
    return false;

  const live = lookup(evidence.tabId);
  return (
    !!live &&
    live.revision === evidence.revision &&
    live.snapshotId === evidence.snapshotId
  );
}

function decodeObjectArgs(args: unknown): object | undefined {
  const decoded =
    typeof args === "string"
      ? Result.wrap((): unknown => JSON.parse(args))
      : Result.Ok(args);
  if (Result.isErr(decoded)) return;

  const value = decoded.value;
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return;

  return value;
}

export function replayableCall(
  call: ToolCall,
  live?: BrowserEvidence,
): ToolCall | undefined {
  const args = decodeObjectArgs(call.args);
  if (!args) return;

  const { toolName } = call;
  if (!isBrowserCall(toolName)) return call;

  // Replay the decoded arguments, not raw JSON with shadowed keys or Zod output.
  const replay = { ...call, args };
  if (toolName === "getNavigationPolicy" || toolName === "listTabs") {
    if (Object.keys(args).length !== 0) return;
    if (toolName === "listTabs" && live?.purpose !== "tabs") return;
    return replay;
  }
  if (!live || !("tabId" in live)) return;

  const parsed = tabReplaySchemas.get(toolName)?.safeParse(args);
  if (!parsed?.success) return;

  const { tabId, snapshotId, text } = parsed.data;
  if (tabId !== live.tabId) return;
  if (snapshotId !== undefined && snapshotId !== live.snapshotId) return;
  if (text !== undefined) return;
  return replay;
}

export function uniqueCallIds(groups: CanonicalMessage[][]): void {
  const originals = new Set(
    groups.flatMap((group) =>
      group.flatMap((message) =>
        message.role === "assistant"
          ? (message.toolCalls?.map(({ callId }) => callId) ?? [])
          : [],
      ),
    ),
  );

  const used = new Set<string>();

  groups.forEach((group, index) => {
    const message = group[0];
    if (message?.role !== "assistant" || !message.toolCalls?.length) return;

    const replacement: AssistantMessage = {
      ...message,
      toolCalls: message.toolCalls.map((call, i) => {
        let callId = call.callId;
        if (used.has(callId) || !/^[\w-]{1,128}$/.test(callId)) {
          callId = `call_projected_${index}_${i}`;
          while (originals.has(callId) || used.has(callId)) callId += "_";
          const result = group[i + 1];
          if (result?.role === "tool")
            group[i + 1] = { ...result, toolCallId: callId };
        }
        used.add(callId);
        return { ...call, callId };
      }),
    };

    group[0] = replacement;
  });
}
