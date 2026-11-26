import type { ToolCall, UserMessage } from "@/core/messages";
import {
  type TaskCheckpoint,
  taskCheckpointSchema,
} from "@/core/taskCheckpoint";
import { ToolFailure } from "@/core/toolFailure";
import { isRecoverySnapshot } from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";
import { browserTabId, isBrowserMutation } from "./browserCalls";

type Pending = TaskCheckpoint["pending"][number];

export function continuationCheckpoint(
  request: UserMessage,
  previous: TaskCheckpoint | undefined,
): TaskCheckpoint | undefined {
  if (request.content.length !== 1 || request.content[0].type !== "text")
    return;
  // Only inherit on an unambiguous, stand-alone continuation. Corrections and
  // new constraints always start a new checkpoint.
  if (
    /^(?:please\s+)?(?:continue|resume)(?:\s+(?:the\s+(?:same|previous)\s+task|where you left off))?[.!]?$/i.test(
      request.content[0].text.trim(),
    )
  ) {
    return previous;
  }
}

export class TurnCheckpoint {
  activeTab?: string;
  private readonly facts: TaskCheckpoint["facts"];
  private readonly pending: TaskCheckpoint["pending"];
  private readonly linkVisits: NonNullable<TaskCheckpoint["linkVisits"]>;
  private readonly destinations = new Map<
    string,
    {
      url: string;
      revision: number;
      pending: Pending;
      link?: { sourceHeading: string; label: string };
    }
  >();

  constructor(previous?: TaskCheckpoint) {
    this.activeTab = previous?.activeTab;
    this.facts = [...(previous?.facts ?? [])];
    this.pending = [...(previous?.pending ?? [])];
    this.linkVisits = [...(previous?.linkVisits ?? [])];
  }

  record(call: ToolCall, result: ToolResult): void {
    const evidence = result.evidence;
    const navigation =
      evidence?.purpose === "navigation" ? evidence : undefined;
    const tabId =
      evidence && "tabId" in evidence ? evidence.tabId : browserTabId(call);
    if (!tabId) return;

    const uncertain =
      !result.ok &&
      result.error instanceof ToolFailure &&
      result.error.kind === "ACTION_UNCERTAIN";
    if (!result.ok && !uncertain) return;
    this.activeTab = tabId;

    if (evidence && isRecoverySnapshot(evidence)) {
      const destination = this.destinations.get(tabId);
      if (
        destination &&
        evidence.revision > destination.revision &&
        evidence.documentUrl !== destination.url
      ) {
        // A later visit to the expected URL cannot verify this link if the first
        // whole-page observation of its outcome was somewhere else.
        destination.link = undefined;
      }
      if (
        destination &&
        evidence.revision > destination.revision &&
        evidence.documentUrl === destination.url
      ) {
        this.destinations.delete(tabId);
        const index = this.pending.lastIndexOf(destination.pending);
        if (index < 0) return;
        const [pending] = this.pending.splice(index, 1);
        if (
          pending.action !== "navigate" &&
          pending.action !== "newTab" &&
          pending.action !== "click"
        )
          return;
        this.facts.push({
          tabId,
          kind: "destination-observed",
          action: pending.action,
          observedBy: "getAriaSnapshot",
        });
        if (this.facts.length > 8) this.facts.shift();
        if (destination.link && evidence.heading) {
          const visit = {
            tabId,
            ...destination.link,
            destinationHeading: evidence.heading,
          };
          const duplicate = this.linkVisits.findIndex(
            (entry) =>
              entry.tabId === tabId &&
              entry.sourceHeading === visit.sourceHeading &&
              entry.label === visit.label &&
              entry.destinationHeading === visit.destinationHeading,
          );
          if (duplicate !== -1) this.linkVisits.splice(duplicate, 1);
          this.linkVisits.push(visit);
          if (this.linkVisits.length > 3) this.linkVisits.shift();
        }
      }
      return;
    }

    const action = call.toolName;
    if (
      (!isBrowserMutation(action) && action !== "newTab") ||
      (!uncertain && (action === "scroll" || action === "scrollIntoView"))
    )
      return;
    const pending: Pending = {
      tabId,
      action,
      outcome: uncertain ? "uncertain" : "executed",
    };
    if (action === "navigate" || action === "newTab" || action === "reload") {
      this.destinations.delete(tabId);
    }
    if (navigation) {
      pending.condition =
        action === "click"
          ? "observe-click-destination"
          : "observe-requested-destination";
      this.destinations.set(tabId, {
        url: navigation.destination,
        revision: navigation.revision,
        pending,
        link: action === "click" ? navigation.link : undefined,
      });
    }
    this.pending.push(pending);
    if (this.pending.length > 8) this.pending.shift();
  }

  snapshot(): TaskCheckpoint | undefined {
    if (!this.activeTab && !this.pending.length && !this.facts.length) return;
    const checkpoint = {
      activeTab: this.activeTab,
      facts: this.facts,
      pending: this.pending,
    };
    for (let i = 0; i < this.linkVisits.length; i++) {
      const parsed = taskCheckpointSchema.safeParse({
        ...checkpoint,
        linkVisits: this.linkVisits.slice(i),
      });
      if (parsed.success) return parsed.data;
    }
    return taskCheckpointSchema.safeParse(checkpoint).data;
  }
}
