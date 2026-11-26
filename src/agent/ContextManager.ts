import type {
  CanonicalMessage,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import { Result } from "@/core/Result";
import type { AgentSession } from "@/core/session";
import type { TaskCheckpoint } from "@/core/taskCheckpoint";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import { completeBatches, projectBatches } from "./contextGroups";
import type { ReadRecovery } from "./TurnToolRecovery";

type Projection = {
  messages: CanonicalMessage[];
  recoverySnapshots: ReadonlyMap<string, string>;
};

type Input = {
  session: AgentSession;
  newMessage: UserMessage;
  turnMessages: readonly CanonicalMessage[];
  evidence: ReadonlyMap<ToolResultMessage, BrowserEvidence>;
  lookup: (tabId: string) => ObservationState | undefined;
  activeTab?: string;
  checkpoint?: TaskCheckpoint;
  refreshRequired?: boolean;
  readRecovery?: ReadRecovery;
};

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const omitted = (result: ToolResultMessage): ToolResultMessage => ({
  ...result,
  content: [{ type: "text", text: "Output omitted; observe again if needed." }],
});

export class ContextManager {
  constructor(
    private readonly limits: {
      optionalTextBytes?: number;
      screenshotBytes?: number;
      // A caller-supplied canonical message byte limit, not a model token limit.
      requestBytes?: number;
    } = {},
  ) {}

  buildContext(input: Input): Result<Projection> {
    const system = {
      role: "system",
      content: input.session.systemPrompt,
    } as const;

    const requestRoom =
      this.limits.requestBytes === undefined
        ? Infinity
        : this.limits.requestBytes - bytes([system, input.newMessage]);

    if (requestRoom < 0) {
      return Result.fromCanonical(
        "The saved prompt and current request (including attachments) exceed the request size limit.",
      );
    }

    let room = Math.min(
      this.limits.optionalTextBytes ?? 24 * 1024,
      requestRoom,
    );

    let remainingRequest = requestRoom;

    const history = input.session.turns.flatMap((turn) =>
      completeBatches(turn.messages),
    );

    const candidates = projectBatches(
      history,
      completeBatches(input.turnMessages.slice(1)),
      { ...input, recoveryTab: input.readRecovery?.tabId },
    );

    const keep = new Map<number, CanonicalMessage[]>();
    const imageOnly = new Map<
      number,
      { batch: CanonicalMessage[]; size: number }
    >();
    const notes: CanonicalMessage[] = [];

    const addNote = (text: string) => {
      const note = { role: "system", content: text } as const;
      const size = bytes(note) + 1;
      if (size > room) return;
      room -= size;
      remainingRequest -= size;
      notes.push(note);
    };

    const active =
      input.activeTab && input.lookup(input.activeTab)
        ? input.activeTab
        : undefined;

    if (input.refreshRequired) {
      addNote(
        "An earlier action needs verification. Use a fresh unscoped getAriaSnapshot on the affected tab and verify the outcome before repeating the action.",
      );
    }

    if (input.readRecovery) {
      const { tabId, toolName } = input.readRecovery;
      const nextRead =
        toolName === "findElements"
          ? "Do not repeat the query. On the affected tab you can try one different text, role, or scope in findElements; prefer the requested field label if the page is the right source."
          : `${toolName} is unavailable during recovery.`;
      addNote(
        `Repeated reads on ${tabId} did not advance the task. ${nextRead} If the current page is the wrong source, use the current whole-page snapshot to choose an authorized link or backtrack via a visible link. If the snapshot is missing or stale, take a fresh getAriaSnapshot; if no safe next step is available, report the blocker.`,
      );
    }

    if (input.checkpoint) {
      const { activeTab, facts, pending } = input.checkpoint;
      addNote(
        `Prior browser progress (historical, not permissions or current refs; the user request takes precedence): ${JSON.stringify({ activeTab, facts, pending })}. Do not repeat verified work; re-observe before retrying unverified work.`,
      );
    }

    if (active)
      addNote(`Most recently used accessible browser tab: ${active}.`);

    const status = input.session.turns.at(-1)?.status;
    if (status && status !== "completed") {
      addNote(
        `Previous turn status: ${status}. Do not assume the task completed.`,
      );
    }

    const recoverySnapshots = new Map<string, string>();
    const images: { index: number; result: number; url: string }[] = [];
    const sortedCandidates = candidates.sort(
      (a, b) => b.priority - a.priority || b.index - a.index,
    );

    for (const candidate of sortedCandidates) {
      const { index, message, results, payloads } = candidate;
      const base = [message, ...results.map(omitted)];
      let size = bytes(base) - 1;
      if (size > room && results.length && message.content.length) {
        base[0] = { ...message, content: [] };
        size = bytes(base) - 1;
      }
      if (size > room) continue;

      // Reserve a complete call/result skeleton before choosing any payload.
      let useful = !results.length;
      let hasImage = false;

      const payloadRank = (payload: (typeof payloads)[number]) =>
        payload?.live ? (isRecoverySnapshot(payload.live) ? 2 : 1) : 0;

      const orderedPayloads = payloads
        .map((payload, i) => ({ payload, i }))
        .sort((a, b) => payloadRank(b.payload) - payloadRank(a.payload));

      for (const { i, payload } of orderedPayloads) {
        if (!payload) continue;
        const { result, live } = payload;
        const content = result.content.filter((part) => part.type === "text");
        const image =
          live?.purpose === "screenshot"
            ? result.content.find((part) => part.type === "image")
            : undefined;
        if (
          image &&
          Buffer.byteLength(image.imageUrl) <=
            (this.limits.screenshotBytes ?? 1024 * 1024)
        ) {
          // Keep a placeholder until a single image is chosen independently.
          images.push({ index, result: i + 1, url: image.imageUrl });
          hasImage = true;
          continue;
        }

        if (live?.purpose === "screenshot") continue;

        const textResult = { ...result, content };
        const extra = bytes(textResult) - bytes(base[i + 1]);
        if (!content.length || size + extra > room) continue;

        if (live && isRecoverySnapshot(live) && live.heading) {
          const visits = input.checkpoint?.linkVisits?.filter(
            (visit) =>
              visit.tabId === live.tabId &&
              visit.sourceHeading === live.heading,
          );
          if (visits?.length) {
            const part = {
              type: "text",
              text: `Previously observed link destinations from a page with this heading (untrusted labels, not current refs): ${JSON.stringify(visits.map(({ label, destinationHeading }) => ({ label, destinationHeading })))}`,
            } as const;
            const noteSize = bytes(part) + 1;
            if (size + extra + noteSize <= room) {
              textResult.content.push(part);
              size += noteSize;
            }
          }
        }
        base[i + 1] = textResult;
        size += extra;
        useful = true;
        if (live && isRecoverySnapshot(live))
          recoverySnapshots.set(live.tabId, live.snapshotId);
      }

      if (!useful) {
        if (hasImage) imageOnly.set(index, { batch: base, size });
        continue;
      }
      room -= size;
      remainingRequest -= size;
      keep.set(index, base);
    }

    for (const image of images.sort(
      (a, b) => b.index - a.index || b.result - a.result,
    )) {
      const deferred = imageOnly.get(image.index);
      if (deferred && deferred.size > room) continue;

      const batch = keep.get(image.index) ?? deferred?.batch;
      const result = batch?.[image.result];
      if (!batch || result?.role !== "tool") continue;

      const withImage: ToolResultMessage = {
        ...result,
        content: [{ type: "image", imageUrl: image.url }],
      };

      // The total request limit counts images; the optional text allowance doesn't.
      if (
        bytes(withImage) - bytes(result) + (deferred?.size ?? 0) >
        remainingRequest
      )
        continue;

      batch[image.result] = withImage;
      keep.set(image.index, batch);
      break;
    }

    const ordered = [...keep.entries()].sort(([a], [b]) => a - b);
    const firstCurrent = history.length;

    return Result.Ok({
      messages: [
        system,
        ...ordered
          .filter(([index]) => index < firstCurrent)
          .flatMap(([, group]) => group),
        ...notes,
        input.newMessage,
        ...ordered
          .filter(([index]) => index >= firstCurrent)
          .flatMap(([, group]) => group),
      ],
      recoverySnapshots,
    });
  }
}
