import type {
  CanonicalMessage,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import { Result } from "@/core/Result";
import type { AgentSession } from "@/core/session";
import type { TaskCheckpoint } from "@/core/taskCheckpoint";
import {
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import type { TurnToolRecovery } from "../recovery/TurnToolRecovery";
import { type Candidate, priority } from "./browserProjection";
import { collectPriorContext, projectCurrentTurn } from "./contextCandidates";
import { messageBytes } from "./projectedMessages";
import { prepareRecoveryContext } from "./recoveryContext";
import type { TurnEvidence } from "./TurnEvidence";

type Projection = {
  messages: CanonicalMessage[];
  recoverySnapshots: ReadonlyMap<string, string>;
};

export type ContextInput = {
  session: AgentSession;
  newMessage: UserMessage;
  turnMessages: readonly CanonicalMessage[];
  evidence: TurnEvidence;
  lookup: (tabId: string) => ObservationState | undefined;
  activeTab?: string;
  checkpoint?: TaskCheckpoint;
  verification?: ReadonlyMap<string, string | undefined>;
  loopRecovery?: TurnToolRecovery["handoff"];
  withheldTools?: ReadonlySet<string>;
};

export class ContextManager {
  constructor(
    private readonly limits: {
      optionalTextBytes?: number;
      screenshotBytes?: number;
      // A caller-supplied canonical message byte limit, not a model token limit.
      requestBytes?: number;
    } = {},
  ) {}

  buildContext(
    input: ContextInput,
    mode: "normal" | "tight" = "normal",
  ): Result<Projection> {
    const system = {
      role: "system",
      content: input.session.systemPrompt,
    } as const;

    const base = [system, input.newMessage];

    const limit = this.limits.requestBytes ?? Infinity;
    if (messageBytes(base) > limit)
      return Result.fromCanonical(
        "The saved prompt and current request (including attachments) exceed the request size limit.",
      );

    const { guidance, requiredStatus, needsVerification, requiredSnapshot } =
      prepareRecoveryContext(input);

    const requestRoom =
      limit - messageBytes([...base, ...guidance, ...requiredStatus]);

    if (requestRoom < 0)
      return Result.fromCanonical(
        "The request budget cannot fit the required recovery or verification guidance.",
      );

    const { candidates: current, activeTab } = projectCurrentTurn(
      input,
      mode === "tight",
      requiredSnapshot,
    );

    const candidates =
      mode === "normal"
        ? current.concat(
            collectPriorContext(input, activeTab, needsVerification),
          )
        : current;

    const selected = this.select(candidates, requestRoom);
    if (!selected.ok) return selected;

    const { groups, recoverySnapshots } = selected.value;

    return Result.Ok({
      messages: [
        system,
        ...groups
          .filter(({ batch }) => batch < 0)
          .flatMap(({ messages }) => messages),
        ...guidance,
        input.newMessage,
        ...requiredStatus,
        ...groups
          .filter(({ batch }) => batch >= 0)
          .flatMap(({ messages }) => messages),
      ],
      recoverySnapshots,
    });
  }

  private select(candidates: Candidate[], requestRoom: number) {
    const recoverySnapshots = new Map<string, string>();
    const groups: Candidate[] = [];
    const delivered = new Set<ToolResultMessage>();

    let textRoom = this.limits.optionalTextBytes ?? 24 * 1024;
    let usedImage = false;

    // Spend the budget by priority; emit the chosen groups in transcript order.
    candidates.sort(
      (a, b) =>
        b.priority - a.priority || b.batch - a.batch || a.offset - b.offset,
    );

    for (const candidate of [
      ...candidates.filter(({ imageBytes }) => imageBytes === undefined),
      ...candidates.filter(({ imageBytes }) => imageBytes !== undefined),
    ]) {
      const { messages, results, snapshots, omitIfDelivered, imageBytes } =
        candidate;

      if (omitIfDelivered && delivered.has(omitIfDelivered)) continue;
      if (candidate.needsResult && !delivered.has(candidate.needsResult))
        continue;
      if (results?.some((result) => delivered.has(result))) continue;

      const size = messageBytes(messages) - 1;
      const required = candidate.priority === priority.required;
      if (size > requestRoom) {
        if (required && !candidate.native)
          return Result.fromCanonical(
            "The request budget cannot fit a required fresh browser snapshot.",
          );
        continue;
      }

      if (imageBytes !== undefined) {
        if (
          usedImage ||
          imageBytes > (this.limits.screenshotBytes ?? 1024 * 1024)
        )
          continue;
        usedImage = true;
      } else {
        if (!required && size > textRoom) continue;
        textRoom = Math.max(0, textRoom - size);
      }

      requestRoom -= size;
      groups.push(candidate);

      for (const result of results ?? []) delivered.add(result);
      for (const snapshot of snapshots ?? []) {
        if (isRecoverySnapshot(snapshot))
          recoverySnapshots.set(snapshot.tabId, snapshot.snapshotId);
      }
    }

    groups.sort((a, b) => a.batch - b.batch || a.offset - b.offset);
    return Result.Ok({ groups, recoverySnapshots });
  }
}
