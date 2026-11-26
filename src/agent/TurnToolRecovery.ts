import { browserDebug } from "@/core/browserDebug";
import type { ToolCall } from "@/core/messages";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import {
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";
import { isBrowserMutation } from "./browserCalls";

type Verification = {
  blockedAt?: string;
  refreshed?: string;
  reason?:
    | "awaiting-model-iteration"
    | "snapshot-not-in-model-context"
    | "snapshot-no-longer-current";
};

export class TurnToolRecovery {
  private readonly failures = new Map<
    string,
    { evidence: string; count: number }
  >();
  private readonly verify = new Map<string, Verification>();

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
      if (!pending.refreshed) continue;
      const includedSnapshotId = included.get(tabId);
      if (includedSnapshotId !== pending.refreshed) {
        pending.reason = "snapshot-not-in-model-context";
        browserDebug("verification.snapshot-omitted", {
          tabId,
          snapshotId: pending.refreshed,
        });
        continue;
      }
      const current = this.getEvidence(tabId);
      if (current?.snapshotId !== pending.refreshed) {
        pending.reason = "snapshot-no-longer-current";
        browserDebug("verification.snapshot-invalidated", {
          tabId,
          snapshotId: pending.refreshed,
          currentRevision: current?.revision,
          currentSnapshotId: current?.snapshotId,
        });
        continue;
      }
      this.verify.delete(tabId);
      this.resumed.delete(tabId);
      browserDebug("verification.cleared", {
        tabId,
        snapshotId: pending.refreshed,
        revision: current.revision,
      });
    }
  }

  async execute(
    call: ToolCall,
    run: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const { hash, tabId } = fingerprint(call.args);
    const key = `${call.toolName}:${hash}`;

    const mutation = isBrowserMutation(call.toolName);
    const resumed =
      (mutation || call.toolName === "newTab") && this.resumed.size;
    const pending = tabId && mutation ? this.verify.get(tabId) : undefined;
    if (resumed || pending) {
      for (const blockedTabId of resumed
        ? this.resumed
        : tabId
          ? [tabId]
          : []) {
        const blocked = this.verify.get(blockedTabId);
        browserDebug("verification.blocked", {
          tabId: blockedTabId,
          action: call.toolName,
          snapshotId: blocked?.refreshed,
          reason: blocked?.reason ?? "no-fresh-snapshot",
        });
      }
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
          pending.reason = "awaiting-model-iteration";
          browserDebug("verification.snapshot-ready", {
            tabId,
            snapshotId,
            revision: result.evidence.revision,
          });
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

      if (tabId && mutation && result.error.kind === "ACTION_UNCERTAIN") {
        this.verify.set(tabId, { blockedAt: evidence?.snapshotId });
        browserDebug("verification.required", {
          tabId,
          action: call.toolName,
          revision: evidence?.revision,
          snapshotId: evidence?.snapshotId,
        });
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
