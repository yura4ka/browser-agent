import type {
  AssistantMessage,
  CanonicalMessage,
  ToolCall,
  ToolResultMessage,
} from "@/core/messages";
import type { TaskCheckpoint } from "@/core/taskCheckpoint";
import { clipUtf8 } from "@/services/browser/elementProjection";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import { browserTabId, isBrowserMutation } from "../browserToolCalls";
import {
  type Batch,
  isBrowserCall,
  isLiveEvidence,
  replayableCall,
  uniqueCallIds,
} from "./contextGroups";
import { browserData } from "./projectedMessages";
import type { TurnEvidence } from "./TurnEvidence";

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

type Position = Pick<Candidate, "batch" | "offset">;

type Entry = {
  call: ToolCall;
  result: ToolResultMessage;
  live?: BrowserEvidence;
  snapshot?: BrowserEvidence;
  required: boolean;
};

type PreparedBatch = {
  message: AssistantMessage;
  results: ToolResultMessage[];
  entries: Entry[];
  latestBatch: boolean;
  hasRequiredSnapshot: boolean;
};

export function projectBrowserBatches(
  batches: Batch[],
  input: Input,
): Candidate[] {
  const candidates: Candidate[] = [];
  const native: CanonicalMessage[][] = [];
  const positions = new Map<ToolResultMessage, Position>();

  for (const [batch, { message, results }] of batches.entries()) {
    if (message.role !== "assistant") continue;
    const { toolCalls } = message;
    if (!toolCalls?.length) continue;

    const latestBatch = batch === batches.length - 1;
    const entries = results.map((result, i) =>
      prepareEntry(toolCalls[i], result, latestBatch, input),
    );
    const hasRequiredSnapshot = entries.some(({ required }) => required);
    if (input.tight && !hasRequiredSnapshot) continue;

    const replay = buildNativeCandidate(
      batch,
      { message, results, entries, latestBatch, hasRequiredSnapshot },
      input,
    );
    if (replay) {
      candidates.push(replay);
      native.push(replay.messages);
    }

    for (const [i, entry] of entries.entries()) {
      const position = { batch, offset: i * 3 + 1 };
      positions.set(entry.result, position);
      if (input.tight && !entry.required) continue;

      appendResultCandidates(candidates, entry, position, input);
    }
  }

  if (!input.tight) appendHistoricalCandidates(candidates, positions, input);

  uniqueCallIds(native);
  return candidates;
}

function currentEvidence(
  result: ToolResultMessage,
  latestBatch: boolean,
  input: Input,
): BrowserEvidence | undefined {
  const evidence = input.evidence.live.get(result);
  if (!result.success || !evidence) return;

  // Readbacks and tab listings are for the next decision, not reusable history.
  const latestOnly =
    evidence.purpose === "control-state" || evidence.purpose === "tabs";
  if (latestOnly && !latestBatch) return;
  if (isLiveEvidence(evidence, input.lookup)) return evidence;
}

function prepareEntry(
  call: ToolCall,
  result: ToolResultMessage,
  latestBatch: boolean,
  input: Input,
): Entry {
  const live = currentEvidence(result, latestBatch, input);
  const payload = result.content[0];
  const snapshot =
    live &&
    isRecoverySnapshot(live) &&
    payload?.type === "text" &&
    payload.text.trim()
      ? live
      : undefined;
  return {
    call,
    result,
    live,
    snapshot,
    required: !!snapshot && input.required(snapshot),
  };
}

function evidencePriority(
  item: BrowserEvidence,
  required: boolean,
  activeTab: Input["activeTab"],
): number {
  if (required) return priority.required;
  if ("tabId" in item && item.tabId === activeTab) return priority.activeTab;
  return priority.otherTab;
}

function buildNativeCandidate(
  batch: number,
  {
    message,
    results,
    entries,
    latestBatch,
    hasRequiredSnapshot,
  }: PreparedBatch,
  input: Input,
): Candidate | undefined {
  const allResultsRequired = entries.every(({ required }) => required);
  if (hasRequiredSnapshot && !allResultsRequired) return;

  const calls: ToolCall[] = [];
  for (const { call, result, live } of entries) {
    const expiredPolicy =
      !latestBatch && call.toolName === "getNavigationPolicy";
    if (
      !result.success ||
      input.withheldTools?.has(call.toolName) ||
      expiredPolicy
    )
      return;

    const replay = replayableCall(call, live);
    if (!replay) return;
    calls.push(replay);
  }

  const images = results.flatMap((result) =>
    result.content.filter((part) => part.type === "image"),
  );
  const singleLiveScreenshot =
    images.length === 1 &&
    entries.length === 1 &&
    entries[0].live?.purpose === "screenshot";
  if (images.length && !singleLiveScreenshot) return;

  return {
    batch,
    offset: 0,
    messages: [
      {
        ...message,
        toolCalls: calls,
        content: calls.some(({ toolName }) => isBrowserCall(toolName))
          ? []
          : message.content.filter((part) => part.type === "text"),
      },
      ...results,
    ],
    results,
    native: true,
    priority: Math.max(
      ...entries.map(({ live, required }) =>
        live
          ? evidencePriority(live, required, input.activeTab)
          : priority.outcome,
      ),
    ),
    snapshots: entries.flatMap(({ snapshot }) => (snapshot ? [snapshot] : [])),
    imageBytes: images[0] && Buffer.byteLength(images[0].imageUrl),
  };
}

function appendResultCandidates(
  candidates: Candidate[],
  entry: Entry,
  position: Position,
  input: Input,
): void {
  const { live, result, snapshot, required } = entry;
  if (!live) {
    const outcome = buildOutcomeCandidate(entry, position, input);
    if (outcome) candidates.push(outcome);
    return;
  }

  const image =
    live.purpose === "screenshot"
      ? result.content.find((part) => part.type === "image")
      : undefined;

  const data = result.content.flatMap((part) =>
    part.type === "text" ? [part.text] : [],
  );

  if (!image && !data.length) return;

  const block = browserData(
    "Current browser data — live at request construction",
    { data },
  );

  if (image) block.content.push(image);

  candidates.push({
    ...position,
    priority: evidencePriority(live, required, input.activeTab),
    messages: [block],
    snapshots: snapshot ? [snapshot] : undefined,
    results: [result],
    imageBytes: image && Buffer.byteLength(image.imageUrl),
  });

  const linkVisits = buildLinkVisitsCandidate(live, result, position, input);
  if (linkVisits) candidates.push(linkVisits);
}

function buildLinkVisitsCandidate(
  live: BrowserEvidence,
  result: ToolResultMessage,
  position: Position,
  input: Input,
): Candidate | undefined {
  if (input.tight || !isRecoverySnapshot(live) || !live.heading) return;

  const visits = input.linkVisits?.filter(
    ({ tabId, sourceHeading }) =>
      tabId === live.tabId && sourceHeading === live.heading,
  );
  if (!visits?.length) return;

  return {
    ...position,
    offset: position.offset + 1,
    priority:
      live.tabId === input.activeTab ? priority.linkVisits : priority.outcome,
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
  };
}

function buildOutcomeCandidate(
  { call, result }: Entry,
  position: Position,
  input: Input,
): Candidate | undefined {
  if (!isBrowserCall(call.toolName)) return;

  const evidence = input.evidence.live.get(result);
  const tabId =
    evidence && "tabId" in evidence ? evidence.tabId : browserTabId(call);
  const accessibleTab = tabId && input.lookup(tabId) ? tabId : undefined;
  const reportsSuccess =
    isBrowserMutation(call.toolName) || call.toolName === "newTab";
  if (result.success && (!reportsSuccess || (tabId && !accessibleTab))) return;

  const failure = input.evidence.failures.get(result);
  // Never copy result text that might contain mutation arguments or readbacks.
  return {
    ...position,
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
  };
}

function appendHistoricalCandidates(
  candidates: Candidate[],
  positions: ReadonlyMap<ToolResultMessage, Position>,
  input: Input,
): void {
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
