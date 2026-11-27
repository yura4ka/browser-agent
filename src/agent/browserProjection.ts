import type { CanonicalMessage, ToolResultMessage } from "@/core/messages";
import type { TaskCheckpoint } from "@/core/taskCheckpoint";
import { clipUtf8 } from "@/services/browser/elementProjection";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import { browserTabId, isBrowserMutation } from "./browserCalls";
import {
  type Batch,
  isBrowserCall,
  isLiveEvidence,
  replayableCall,
  uniqueCallIds,
} from "./contextGroups";
import { browserData, type TurnEvidence } from "./TurnEvidence";

export const priority = {
  history: 0,
  outcome: 1,
  otherTab: 2,
  historical: 3,
  linkVisits: 4,
  activeTab: 5,
  required: 6,
};

export type Candidate = {
  batch: number;
  offset: number;
  priority: number;
  messages: CanonicalMessage[];
  results?: ToolResultMessage[];
  snapshots?: BrowserEvidence[];
  omitIfDelivered?: ToolResultMessage;
  needsResult?: ToolResultMessage;
  imageBytes?: number;
  native?: boolean;
};

type Input = {
  evidence: TurnEvidence;
  lookup: (tabId: string) => ObservationState | undefined;
  required: (evidence: BrowserEvidence) => boolean;
  activeTab?: string;
  linkVisits?: TaskCheckpoint["linkVisits"];
  withheldTools?: ReadonlySet<string>;
  tight: boolean;
};

export function projectBrowserBatches(
  batches: Batch[],
  input: Input,
): Candidate[] {
  const candidates: Candidate[] = [];
  const native: CanonicalMessage[][] = [];
  const positions = new Map<
    ToolResultMessage,
    { batch: number; offset: number }
  >();
  const level = (item: BrowserEvidence, required: boolean) =>
    required
      ? priority.required
      : "tabId" in item && item.tabId === input.activeTab
        ? priority.activeTab
        : priority.otherTab;

  for (const [batch, { message, results }] of batches.entries()) {
    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    const latestBatch = batch === batches.length - 1;
    const live = results.map((result) => {
      const evidence = input.evidence.live.get(result);
      return result.success &&
        evidence &&
        // Readbacks and tab listings are for the next decision, not reusable history.
        (latestBatch ||
          (evidence.purpose !== "control-state" &&
            evidence.purpose !== "tabs")) &&
        isLiveEvidence(evidence, input.lookup)
        ? evidence
        : undefined;
    });
    const snapshots = live.map((item, i) => {
      const payload = results[i].content[0];
      return item &&
        isRecoverySnapshot(item) &&
        payload?.type === "text" &&
        payload.text.trim()
        ? item
        : undefined;
    });
    const required = snapshots.map((item) => !!item && input.required(item));
    if (input.tight && !required.some(Boolean)) continue;

    const calls = message.toolCalls.map((call, i) =>
      results[i].success &&
      !input.withheldTools?.has(call.toolName) &&
      (latestBatch || call.toolName !== "getNavigationPolicy")
        ? replayableCall(call, live[i])
        : undefined,
    );
    const images = results.flatMap((result) =>
      result.content.filter((part) => part.type === "image"),
    );
    if (
      calls.every((call) => call !== undefined) &&
      (!required.some(Boolean) || required.every(Boolean)) &&
      (!images.length ||
        (images.length === 1 &&
          live[0]?.purpose === "screenshot" &&
          results.length === 1))
    ) {
      const messages: CanonicalMessage[] = [
        {
          ...message,
          toolCalls: calls,
          content: calls.some(({ toolName }) => isBrowserCall(toolName))
            ? []
            : message.content.filter((part) => part.type === "text"),
        },
        ...results,
      ];
      native.push(messages);
      candidates.push({
        batch,
        offset: 0,
        messages,
        results,
        native: true,
        priority: Math.max(
          ...live.map((item, i) =>
            item ? level(item, required[i]) : priority.outcome,
          ),
        ),
        snapshots: snapshots.filter((item) => item !== undefined),
        imageBytes: images[0] && Buffer.byteLength(images[0].imageUrl),
      });
    }

    for (const [i, result] of results.entries()) {
      const offset = i * 3 + 1;
      positions.set(result, { batch, offset });
      if (input.tight && !required[i]) continue;
      const item = live[i];
      if (item) {
        const image =
          item.purpose === "screenshot"
            ? result.content.find((part) => part.type === "image")
            : undefined;
        const data = result.content.flatMap((part) =>
          part.type === "text" ? [part.text] : [],
        );
        if (!image && !data.length) continue;
        const block = browserData(
          "Current browser data — live at request construction",
          { data },
        );
        if (image) block.content.push(image);
        candidates.push({
          batch,
          offset,
          priority: level(item, required[i]),
          messages: [block],
          snapshots: snapshots[i] ? [snapshots[i]] : undefined,
          results: [result],
          imageBytes:
            image?.type === "image"
              ? Buffer.byteLength(image.imageUrl)
              : undefined,
        });
        if (input.tight || !isRecoverySnapshot(item) || !item.heading) continue;
        const visits = input.linkVisits?.filter(
          ({ tabId, sourceHeading }) =>
            tabId === item.tabId && sourceHeading === item.heading,
        );
        if (visits?.length)
          candidates.push({
            batch,
            offset: offset + 1,
            priority:
              item.tabId === input.activeTab
                ? priority.linkVisits
                : priority.outcome,
            messages: [
              browserData(
                "Previously observed link destinations — not current refs",
                visits.map(({ label, destinationHeading }) => ({
                  label,
                  destinationHeading,
                })),
              ),
            ],
            needsResult: result,
          });
        continue;
      }

      const call = message.toolCalls[i];
      if (!isBrowserCall(call.toolName)) continue;
      const evidence = input.evidence.live.get(result);
      const tabId =
        evidence && "tabId" in evidence ? evidence.tabId : browserTabId(call);
      const accessibleTab = tabId && input.lookup(tabId) ? tabId : undefined;
      if (
        result.success &&
        ((!isBrowserMutation(call.toolName) && call.toolName !== "newTab") ||
          (tabId && !accessibleTab))
      )
        continue;
      const failure = input.evidence.failures.get(result);
      // Never copy result text that might contain mutation arguments or readbacks.
      candidates.push({
        batch,
        offset,
        priority: priority.outcome,
        messages: [
          browserData("Recent browser outcome — not verification", {
            tabId: accessibleTab,
            ...(input.withheldTools?.has(call.toolName)
              ? {}
              : { tool: call.toolName }),
            status: failure?.kind ?? (result.success ? "Executed" : "Failed"),
            next: failure?.hint && clipUtf8(failure.hint, 450),
          }),
        ],
      });
    }
  }

  if (!input.tight) {
    for (const { result, message } of input.evidence.project(input.lookup)) {
      const position = positions.get(result);
      if (!position) continue;
      candidates.push({
        ...position,
        offset: position.offset + 2,
        priority: priority.historical,
        messages: [message],
        omitIfDelivered:
          input.evidence.live.get(result)?.purpose === "document-text"
            ? result
            : undefined,
      });
    }
  }
  uniqueCallIds(native);
  return candidates;
}
