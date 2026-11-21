import type { ToolCall } from "@/core/messages";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import {
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";
import { isBrowserMutation } from "./browserCalls";

export class TurnToolRecovery {
  private readonly failures = new Map<
    string,
    { evidence: string; count: number }
  >();
  private readonly verify = new Map<
    string,
    { blockedAt?: string; refreshed?: string }
  >();

  private readonly resumed: Set<string>;

  constructor(
    private readonly getEvidence: (
      tabId: string,
    ) => ObservationState | undefined,
    resumedTabs: Iterable<string> = [],
  ) {
    this.resumed = new Set(resumedTabs);
    for (const tabId of this.resumed) this.verify.set(tabId, {});
  }

  get needsVerification(): boolean {
    return this.verify.size > 0;
  }

  startIteration(included: ReadonlyMap<string, string>): void {
    for (const [tabId, pending] of this.verify) {
      if (
        pending.refreshed &&
        included.get(tabId) === pending.refreshed &&
        this.getEvidence(tabId)?.snapshotId === pending.refreshed
      ) {
        this.verify.delete(tabId);
        this.resumed.delete(tabId);
      }
    }
  }

  async execute(
    call: ToolCall,
    run: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const { hash, tabId } = fingerprint(call.args);
    const key = `${call.toolName}:${hash}`;

    if (
      ((isBrowserMutation(call.toolName) || call.toolName === "newTab") &&
        this.resumed.size) ||
      (tabId && isBrowserMutation(call.toolName) && this.verify.has(tabId))
    ) {
      return toolFailure(
        "VERIFY_REQUIRED",
        "previous tab action",
        "Take an unscoped getAriaSnapshot of the affected tab and verify the expected result before acting again. If it is unavailable, ask the user before retrying.",
      );
    }

    const previous = this.failures.get(key);

    const unchanged =
      previous &&
      previous.evidence ===
        evidenceKey(tabId ? this.getEvidence(tabId) : undefined);

    if (unchanged && previous.count >= 2) {
      return toolFailure(
        "RETRY_LIMIT",
        "repeated tool failure",
        "Get fresh evidence, change strategy, or ask the user.",
      );
    }

    const result = await run();

    if (result.ok) {
      this.failures.delete(key);

      const pending =
        tabId && call.toolName === "getAriaSnapshot"
          ? this.verify.get(tabId)
          : undefined;

      if (pending && result.evidence && isRecoverySnapshot(result.evidence)) {
        const { tabId: observedTab, snapshotId } = result.evidence;
        if (observedTab === tabId && snapshotId !== pending.blockedAt) {
          pending.refreshed = snapshotId;
        }
      }
    } else if (result.error instanceof ToolFailure) {
      const evidence = tabId ? this.getEvidence(tabId) : undefined;
      const state = evidenceKey(evidence);
      const count = unchanged ? previous.count + 1 : 1;

      this.failures.set(key, {
        evidence: state,
        count: result.error.kind === "ACCESS_DENIED" ? 2 : count,
      });

      if (
        tabId &&
        isBrowserMutation(call.toolName) &&
        result.error.kind === "ACTION_UNCERTAIN"
      ) {
        this.verify.set(tabId, { blockedAt: evidence?.snapshotId });
      }
    }

    return result;
  }
}

function evidenceKey(evidence: ObservationState | undefined): string {
  return evidence ? `${evidence.revision}/${evidence.snapshotId ?? ""}` : "";
}

function fingerprint(args: unknown) {
  let parsed = args;
  try {
    if (typeof args === "string") parsed = JSON.parse(args);
  } catch {
    return { hash: Bun.hash(String(args)) };
  }
  try {
    const canonical = JSON.stringify(parsed, (_, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
          )
        : value,
    );
    const tabId =
      parsed &&
      typeof parsed === "object" &&
      "tabId" in parsed &&
      typeof parsed.tabId === "string"
        ? parsed.tabId
        : undefined;
    return { hash: Bun.hash(canonical ?? ""), tabId };
  } catch {
    return { hash: Bun.hash("") };
  }
}
