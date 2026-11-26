import type { ToolCall } from "@/core/messages";
import { ToolFailure } from "@/core/toolFailure";
import { isRecoverySnapshot } from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";

type LoopGuard = {
  key: string;
  tabId?: string;
  warning: ToolFailure;
  limit: "NO_PROGRESS_LIMIT" | "RETRY_LIMIT";
  blocks: (call: ToolCall) => boolean;
  accepts: (call: ToolCall, result: ToolResult, novel: boolean) => boolean;
  allowsQueuedCall?: (call: ToolCall) => boolean;
  probe?: (call: ToolCall, snapshotIncluded: boolean) => string | undefined;
  followUpProbes?: boolean;
  canRefresh?: boolean;
  withheldTool?: string;
};

type Episode = LoopGuard & {
  attempts?: Set<string>;
  advanced?: boolean;
  refreshed?: string;
  refreshUsed?: boolean;
};

export class TurnLoopRecovery {
  private readonly pending = new Map<string, Episode>();
  private active: Episode[] = [];
  private included: ReadonlyMap<string, string> = new Map();

  constructor(
    private readonly isCurrent: (tabId: string, snapshotId: string) => boolean,
  ) {}

  get handoff(): readonly Episode[] {
    return [...this.pending.values()].filter((guard) => !guard.advanced);
  }

  start(included: ReadonlyMap<string, string>): void {
    this.included = included;
    this.active = [...this.handoff];
    this.pending.clear();
  }

  resolve(key: string): void {
    const guard = this.active.find((episode) => episode.key === key);
    if (guard) guard.advanced = true;
  }

  stall(guard: LoopGuard): ToolFailure {
    // A warning in a batch is not yet a model opportunity. Keep the first
    // warning and don't renew an already active episode.
    if (
      !this.active.some(({ key }) => key === guard.key) &&
      !this.pending.has(guard.key)
    )
      this.pending.set(guard.key, guard);
    return guard.warning;
  }

  block(call: ToolCall): ToolFailure | undefined {
    for (const guard of this.pending.values()) {
      if (guard.blocks(call) && !guard.allowsQueuedCall?.(call))
        return guard.warning;
    }
    const probes: [Episode, string][] = [];
    for (const guard of this.active) {
      if (!guard.blocks(call)) continue;
      const snapshotId = guard.tabId && this.included.get(guard.tabId);
      const visible =
        !!guard.tabId &&
        !!snapshotId &&
        this.isCurrent(guard.tabId, snapshotId);
      const probe = guard.probe?.(call, visible);
      if (
        probe &&
        !guard.attempts?.has(probe) &&
        (!guard.attempts?.size || (guard.followUpProbes && guard.advanced))
      ) {
        probes.push([guard, probe]);
        continue;
      }
      return guard.warning;
    }
    for (const [guard, probe] of probes) {
      guard.attempts ??= new Set();
      guard.attempts.add(probe);
    }
  }

  observe(call: ToolCall, result: ToolResult, novel: boolean): void {
    for (const guard of this.pending.values()) {
      // Keep blocking duplicates until the batch ends, even if a distinct
      // queued call already made the handoff unnecessary.
      if (guard.allowsQueuedCall && guard.blocks(call))
        guard.advanced ||= guard.accepts(call, result, novel);
    }
    const evidence = result.evidence;
    for (const guard of this.active) {
      guard.advanced ||= guard.accepts(call, result, novel);
      if (
        guard.canRefresh &&
        !guard.refreshUsed &&
        guard.tabId &&
        !this.included.has(guard.tabId) &&
        result.ok &&
        evidence &&
        isRecoverySnapshot(evidence) &&
        evidence.tabId === guard.tabId
      ) {
        guard.refreshed = evidence.snapshotId;
      }
    }
  }

  finish(): ToolFailure | undefined {
    for (const guard of this.active) {
      if (guard.advanced) continue;
      if (
        guard.tabId &&
        guard.refreshed &&
        this.isCurrent(guard.tabId, guard.refreshed)
      ) {
        this.pending.set(guard.key, {
          ...guard,
          refreshed: undefined,
          refreshUsed: true,
        });
        continue;
      }
      return new ToolFailure(
        guard.limit,
        guard.warning.message.replace(/^\w+: /, ""),
        "Stopped because the recovery attempt did not advance the task.",
      );
    }
  }
}
