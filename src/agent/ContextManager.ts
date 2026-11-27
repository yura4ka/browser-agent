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
import {
  type Candidate,
  priority,
  projectBrowserBatches,
} from "./browserProjection";
import { completeBatches } from "./contextGroups";
import { browserData, messageBytes, type TurnEvidence } from "./TurnEvidence";
import type { TurnToolRecovery } from "./TurnToolRecovery";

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

function prepareRecoveryContext(input: ContextInput) {
  const verificationTabs = [...(input.verification?.keys() ?? [])];
  const loopTabs = new Set<string>();
  const guidance: CanonicalMessage[] = [];

  for (const { tabId, warning } of input.loopRecovery ?? []) {
    if (tabId) loopTabs.add(tabId);
    guidance.push({
      role: "system",
      content: `Loop recovery${tabId ? ` on ${tabId}` : ""}: ${warning.message}. ${warning.hint} Blocked repeats are not executed. If you cannot make progress, report the blocker.`,
    });
  }

  if (verificationTabs.length) {
    guidance.push({
      role: "system",
      content: `An earlier action needs verification on: ${verificationTabs.join(", ")}. Use a fresh unscoped getAriaSnapshot on any affected tab without a current verification snapshot. Verify the outcome before repeating the action.`,
    });
  }

  const needsVerification = (tabId: string) =>
    input.verification?.has(tabId) || loopTabs.has(tabId);

  const requiredSnapshot = (item: BrowserEvidence) =>
    isRecoverySnapshot(item) &&
    (input.verification?.get(item.tabId) === item.snapshotId ||
      loopTabs.has(item.tabId));

  const pending = input.checkpoint?.pending.filter(({ tabId }) =>
    needsVerification(tabId),
  );

  const branches = input.loopRecovery?.flatMap((item) =>
    "branches" in item && item.branches ? [item.branches] : [],
  );

  const requiredStatus: CanonicalMessage[] = [];

  if (pending?.length) {
    requiredStatus.push(
      browserData("Pending browser actions — verify before retrying", pending),
    );
  }

  if (branches?.length) {
    requiredStatus.push(
      browserData(
        "Navigation recovery — tried links and untried current link labels",
        branches,
      ),
    );
  }

  return { guidance, requiredStatus, needsVerification, requiredSnapshot };
}

function projectCurrentTurn(
  input: ContextInput,
  tight: boolean,
  required: (item: BrowserEvidence) => boolean,
) {
  const states = new Map<string, ObservationState | undefined>();

  const lookup = (tabId: string) => {
    if (!states.has(tabId)) states.set(tabId, input.lookup(tabId));
    return states.get(tabId);
  };

  const activeTab =
    input.activeTab && lookup(input.activeTab) ? input.activeTab : undefined;

  const current = completeBatches(input.turnMessages.slice(1));

  const candidates = projectBrowserBatches(current, {
    evidence: input.evidence,
    lookup,
    activeTab,
    withheldTools: input.withheldTools,
    linkVisits: input.checkpoint?.linkVisits,
    tight,
    required,
  });

  return { candidates, activeTab };
}

function collectPriorContext(
  input: ContextInput,
  activeTab: string | undefined,
  needsVerification: (tabId: string) => boolean,
): Candidate[] {
  const candidates: Candidate[] = [];
  const history = input.session.turns.flatMap((turn) =>
    completeBatches(turn.messages),
  );

  for (const [i, { message, results }] of history.entries()) {
    if (results.length) continue;

    const content = message.content.filter((part) => part.type === "text");
    if (content.length) {
      candidates.push({
        batch: i - history.length - 1,
        offset: 0,
        priority: priority.history,
        messages: [{ ...message, content }],
      });
    }
  }

  if (input.checkpoint) {
    const { facts, pending } = input.checkpoint;
    candidates.push({
      batch: 0,
      offset: -1,
      priority: priority.outcome,
      messages: [
        browserData(
          "Prior browser progress — action status, not permission or current refs",
          {
            activeTab,
            facts,
            pending: pending.filter(({ tabId }) => !needsVerification(tabId)),
          },
        ),
      ],
    });
  }

  const status = input.session.turns.at(-1)?.status;

  if (status && status !== "completed") {
    candidates.push({
      batch: -1,
      offset: 0,
      priority: priority.history,
      messages: [
        {
          role: "system",
          content: `Previous turn status: ${status}. Do not assume the task completed.`,
        },
      ],
    });
  }

  return candidates;
}
