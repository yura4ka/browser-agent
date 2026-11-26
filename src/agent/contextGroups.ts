import type {
  AssistantMessage,
  CanonicalMessage,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import type {
  BrowserEvidence,
  ObservationState,
} from "@/services/browser/evidence";
import { isRecoverySnapshot } from "@/services/browser/evidence";
import { browserTabId, isBrowserMutation } from "./browserCalls";

type Batch = {
  message: UserMessage | AssistantMessage;
  results: ToolResultMessage[];
};

type BrowserContext = {
  evidence: ReadonlyMap<ToolResultMessage, BrowserEvidence>;
  lookup: (tabId: string) => ObservationState | undefined;
  activeTab?: string;
  recoveryTabs?: ReadonlySet<string>;
};

const observations = new Set([
  "getAriaSnapshot",
  "findElements",
  "getTextContent",
  "inspectElement",
  "screenshot",
  "listTabs",
]);

function isBrowserCall(name: string) {
  return observations.has(name) || isBrowserMutation(name) || name === "newTab";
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
      }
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

function liveEvidence(
  evidence: BrowserEvidence,
  lookup: BrowserContext["lookup"],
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

export function projectBatches(
  history: Batch[],
  current: Batch[],
  input: BrowserContext,
) {
  const batches = [...history, ...current];
  const originals = new Set(
    batches.flatMap(({ results }) =>
      results.map(({ toolCallId }) => toolCallId),
    ),
  );
  const usedIds = new Set<string>();
  const states = new Map<string, ObservationState | undefined>();

  const lookup = (tabId: string) => {
    if (!states.has(tabId)) states.set(tabId, input.lookup(tabId));
    return states.get(tabId);
  };

  return batches.map((batch, index) => {
    const current = index >= history.length;
    let priority = current ? 1 : 0;
    let message = {
      ...batch.message,
      content: batch.message.content.filter((part) => part.type === "text"),
    };
    const results = [...batch.results];

    const payloads = results.map((result) => {
      if (!current && result.toolName === "getNavigationPolicy")
        return undefined;

      const evidence = input.evidence.get(result);
      const live =
        evidence && liveEvidence(evidence, lookup) ? evidence : undefined;

      if (live && live.purpose !== "screenshot") {
        priority = Math.max(
          priority,
          isRecoverySnapshot(live) && input.recoveryTabs?.has(live.tabId)
            ? 5
            : "tabId" in live && live.tabId === input.activeTab
              ? 4
              : 3,
        );
      }

      if (current && (!result.success || !observations.has(result.toolName))) {
        priority = Math.max(priority, 2);
      }

      if (result.success && observations.has(result.toolName) && !live)
        return undefined;

      return { result, live };
    });

    if (message.role === "assistant" && message.toolCalls?.length) {
      message = {
        ...message,
        content: message.toolCalls.some(({ toolName }) =>
          isBrowserCall(toolName),
        )
          ? []
          : message.content,
        toolCalls: message.toolCalls.map((call, i) => {
          let callId = call.callId;
          if (usedIds.has(callId) || !/^[\w-]{1,128}$/.test(callId)) {
            callId = `call_projected_${index}_${i}`;
            while (originals.has(callId)) callId += "_";
            results[i] = { ...results[i], toolCallId: callId };
            const payload = payloads[i];
            if (payload) payload.result = results[i];
          }
          usedIds.add(callId);
          if (!isBrowserCall(call.toolName)) return { ...call, callId };

          // Replayed browser calls describe past work, not executable arguments.
          // Allowlist the tab target; never copy refs, submitted values or URLs.
          const tabId = browserTabId(call);
          return {
            ...call,
            callId,
            args: tabId && lookup(tabId) ? { tabId } : {},
          };
        }),
      };
    }

    return { index, message, results, payloads, priority };
  });
}
