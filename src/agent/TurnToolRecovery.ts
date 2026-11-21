import type { ToolCall } from "@/core/messages";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import type { ToolResult } from "@/tools/types";

const mutations = new Set([
  "click",
  "fillText",
  "clear",
  "setChecked",
  "selectOption",
  "scrollIntoView",
  "scroll",
  "navigate",
  "reload",
]);

type Evidence = { revision: number; snapshotId?: string } | undefined;

export class TurnToolRecovery {
  private readonly failures = new Map<
    string,
    { evidence: string; count: number }
  >();
  private readonly verify = new Map<
    string,
    { blockedAt?: string; refreshed?: string }
  >();

  constructor(private readonly getEvidence: (tabId: string) => Evidence) {}

  startIteration(): void {
    for (const [tabId, pending] of this.verify) {
      if (
        pending.refreshed &&
        this.getEvidence(tabId)?.snapshotId === pending.refreshed
      ) {
        this.verify.delete(tabId);
      }
    }
  }

  async execute(
    call: ToolCall,
    run: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const { hash, tabId } = fingerprint(call.args);
    const key = `${call.toolName}:${hash}`;

    if (tabId && mutations.has(call.toolName) && this.verify.has(tabId)) {
      return toolFailure(
        "VERIFY_REQUIRED",
        "previous tab action",
        "Refresh the tab with getAriaSnapshot and verify the expected result before acting again.",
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

      if (tabId && pending) {
        const snapshotId = this.getEvidence(tabId)?.snapshotId;
        if (snapshotId && snapshotId !== pending.blockedAt)
          pending.refreshed = snapshotId;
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
        mutations.has(call.toolName) &&
        result.error.kind === "ACTION_UNCERTAIN"
      ) {
        this.verify.set(tabId, { blockedAt: evidence?.snapshotId });
      }
    }

    return result;
  }
}

function evidenceKey(evidence: Evidence): string {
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
