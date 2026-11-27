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
  evidenceTab,
  failureDetails,
  isWriteReadback,
  replayBrowserExchange,
  safeBrowserText,
  safeReplayCall,
  withheldFillReadback,
} from "./browserReplay";
import { type Batch, isBrowserCall, isLiveEvidence } from "./contextGroups";
import { browserData } from "./projectedMessages";
import type { TurnEvidence } from "./TurnEvidence";

export const priority = {
  history: 1,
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
  compact?: CanonicalMessage[];
  summary?: CanonicalMessage[];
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
  pending?: TaskCheckpoint["pending"];
  withheldTools?: ReadonlySet<string>;
  availableTools?: ReadonlySet<string>;
  tight: boolean;
  firstBatch?: number;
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
  entries: Entry[];
  latestBatch: boolean;
  hasRequiredSnapshot: boolean;
};

export function projectBrowserBatches(
  batches: Batch[],
  input: Input,
): Candidate[] {
  const candidates: Candidate[] = [];
  const positions = new Map<ToolResultMessage, Position>();
  const historical = new Map(
    input.tight
      ? []
      : input.evidence
          .project(input.lookup)
          .map(({ result, message }) => [result, message] as const),
  );

  for (const [index, { message, results }] of batches.entries()) {
    const batch = (input.firstBatch ?? 0) + index;
    if (message.role !== "assistant") continue;
    const { toolCalls } = message;
    if (!toolCalls?.length) continue;

    const latestBatch = batch >= 0 && index === batches.length - 1;
    const entries = results.map((result, i) =>
      prepareEntry(toolCalls[i], result, latestBatch, input),
    );
    const hasRequiredSnapshot = entries.some(({ required }) => required);
    const pendingDestination =
      latestBatch &&
      entries.some(({ call, result }) => {
        const tabId =
          evidenceTab(input.evidence.live.get(result)) ?? browserTabId(call);
        return (
          !!tabId &&
          result.success &&
          needsDestinationObservation(call.toolName, tabId, latestBatch, input)
        );
      });
    if (input.tight && !hasRequiredSnapshot && !pendingDestination) continue;

    const replay = buildNativeCandidate(
      batch,
      { message, entries, latestBatch, hasRequiredSnapshot },
      input,
      historical,
    );
    if (replay) candidates.push(replay);

    for (const [i, entry] of entries.entries()) {
      const position = { batch, offset: i * 3 + 1 };
      positions.set(entry.result, position);
      if (input.tight && !entry.required && !pendingDestination) continue;

      appendResultCandidates(candidates, entry, position, input);
    }
  }

  appendHistoricalCandidates(candidates, positions, historical);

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
  { message, entries, latestBatch, hasRequiredSnapshot }: PreparedBatch,
  input: Input,
  historical: ReadonlyMap<ToolResultMessage, AssistantMessage>,
): Candidate | undefined {
  const allResultsRequired = entries.every(({ required }) => required);
  if (hasRequiredSnapshot && !allResultsRequired) return;

  const calls: ToolCall[] = [];
  const projected: ToolResultMessage[] = [];
  const retained: Entry[] = [];
  for (const entry of entries) {
    const { call, result, live } = entry;
    if (input.withheldTools?.has(call.toolName)) continue;
    if (!isBrowserCall(call.toolName)) {
      if (
        !input.availableTools?.has(call.toolName) ||
        !safeReplayCall(call, result)
      )
        continue;
      const diagnostic = result.success
        ? undefined
        : failureDetails(result, input.evidence.failures.get(result));
      calls.push(call);
      projected.push({
        ...result,
        content: diagnostic
          ? [
              {
                type: "text",
                text: [diagnostic.status, diagnostic.hint]
                  .filter(Boolean)
                  .join("\n"),
              },
            ]
          : result.content.map((part) =>
              part.type === "text"
                ? { ...part, text: safeBrowserText(part.text) }
                : part,
            ),
      });
      retained.push(entry);
      continue;
    }

    const metadata = input.evidence.live.get(result);
    const tabId = evidenceTab(metadata) ?? browserTabId(call);
    const accessible = tabId && input.lookup(tabId);
    const failure = input.evidence.failures.get(result);
    const next =
      accessible &&
      result.success &&
      needsDestinationObservation(call.toolName, tabId, latestBatch, input)
        ? snapshotHint(tabId)
        : undefined;
    const replay = replayBrowserExchange({
      call,
      result,
      live,
      tabId: accessible ? tabId : undefined,
      failure,
      next,
      latest: latestBatch,
      revoked: !!tabId && !accessible,
    });
    if (!replay) continue;
    calls.push(replay.call);
    projected.push(replay.result);
    retained.push(entry);
  }
  if (!retained.length) return;

  const images = projected.flatMap((result) =>
    result.content.filter((part) => part.type === "image"),
  );
  const singleLiveScreenshot =
    images.length === 1 &&
    retained.length === 1 &&
    retained[0].live?.purpose === "screenshot";
  if (images.length && !singleLiveScreenshot) return;

  const assistant: AssistantMessage = {
    role: message.role,
    toolCalls: calls,
    content: calls.every(({ toolName }) => !isBrowserCall(toolName))
      ? message.content
          .filter((part) => part.type === "text")
          .map((part) => ({ ...part, text: safeBrowserText(part.text) }))
      : [],
  };
  const retainedResults = retained.map(({ result }) => result);
  const isHistorical = !latestBatch && retained.every(({ live }) => !live);
  const shortened = isHistorical
    ? projected.map((result, i) =>
        shortenResult(result, historical.get(retainedResults[i])),
      )
    : projected;
  const summary = isHistorical
    ? retainedResults.flatMap((result) => historical.get(result) ?? [])
    : [];
  return {
    batch,
    offset: 0,
    messages: [assistant, ...projected],
    compact: shortened.some((result, i) => result !== projected[i])
      ? [assistant, ...shortened]
      : undefined,
    summary: summary.length ? summary : undefined,
    results: retainedResults,
    native: true,
    priority: Math.max(
      ...retained.map(({ live, required, result }) =>
        live
          ? evidencePriority(live, required, input.activeTab)
          : historical.has(result)
            ? priority.historical
            : priority.outcome,
      ),
    ),
    snapshots: retained.flatMap(({ snapshot }) => (snapshot ? [snapshot] : [])),
    imageBytes: images[0] && Buffer.byteLength(images[0].imageUrl),
  };
}

function shortenResult(
  result: ToolResultMessage,
  facts?: AssistantMessage,
): ToolResultMessage {
  if (isWriteReadback(result.toolName)) return result;
  const part = result.content[0];
  if (part?.type !== "text") return result;
  const fact = facts?.content[0];
  if (
    fact?.type === "text" &&
    Buffer.byteLength(fact.text) < Buffer.byteLength(part.text)
  )
    return { ...result, content: [fact] };
  if (Buffer.byteLength(part.text) <= 768) return result;
  const preview = clipUtf8(part.text, 640);
  return {
    ...result,
    content: [
      {
        type: "text",
        text: `${preview}\n[Historical result shortened; not complete.]`,
      },
    ],
  };
}

function needsDestinationObservation(
  name: string,
  tabId: string,
  latest: boolean,
  input: Input,
) {
  if (
    name !== "click" &&
    name !== "newTab" &&
    name !== "navigate" &&
    name !== "reload"
  )
    return false;
  if (
    input.pending?.some(
      (item) => item.tabId === tabId && item.action === name && item.condition,
    )
  )
    return latest;

  return latest && !input.pending;
}

function snapshotHint(tabId: string) {
  return `Next: take a fresh getAriaSnapshot(${JSON.stringify({ tabId })}) to verify the destination or expected change.`;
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
    part.type === "text" ? [safeBrowserText(part.text)] : [],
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
  const diagnostic = result.success
    ? undefined
    : failureDetails(result, failure);
  const withheld = input.withheldTools?.has(call.toolName);
  const readback =
    withheld || !accessibleTab ? undefined : withheldFillReadback(result);
  const hiddenWrite = result.success && isWriteReadback(call.toolName);
  return {
    ...position,
    priority: priority.outcome,
    messages: [
      browserData(
        readback
          ? "Browser write readback — verified at the time of the write, not current field state"
          : "Recent browser outcome — not verification",
        {
          tabId: accessibleTab,
          ...(!withheld && { tool: call.toolName }),
          status: withheld
            ? result.success
              ? "Executed"
              : "Failed"
            : (diagnostic?.status ??
              (hiddenWrite
                ? "Executed; native exchange withheld."
                : "Executed")),
          readback,
          next:
            (!withheld && diagnostic?.hint
              ? clipUtf8(diagnostic.hint, 450)
              : undefined) ??
            (accessibleTab &&
            input.pending?.some(
              (item) =>
                item.tabId === accessibleTab &&
                item.action === call.toolName &&
                item.condition,
            )
              ? snapshotHint(accessibleTab)
              : undefined),
        },
      ),
    ],
    omitIfDelivered: result,
  };
}

function appendHistoricalCandidates(
  candidates: Candidate[],
  positions: ReadonlyMap<ToolResultMessage, Position>,
  historical: ReadonlyMap<ToolResultMessage, AssistantMessage>,
): void {
  for (const [result, message] of historical) {
    const position = positions.get(result);
    if (!position) continue;

    candidates.push({
      ...position,
      offset: position.offset + 2,
      priority: priority.historical,
      messages: [message],
      omitIfDelivered: result,
    });
  }
}
