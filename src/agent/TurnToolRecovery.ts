import { browserDebug } from "@/core/browserDebug";
import type { ToolCall } from "@/core/messages";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import {
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import { newTabTool } from "@/tools/tools/browser/newTabTool";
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

type ReadProgress = {
  output: bigint;
  count: number;
  warnedAt?: number;
};

type ScrollProgress = {
  attempts: number;
  snapshot?: string;
  viewport?: bigint;
};

export type ReadRecovery = {
  tabId: string;
  toolName: "findElements" | "getTextContent";
};

export class TurnToolRecovery {
  private readonly failures = new Map<
    string,
    { evidence: string; count: number }
  >();
  private readonly verify = new Map<string, Verification>();
  private readonly reads = new Map<string, Map<string, ReadProgress>>();
  private readonly scrolls = new Map<string, ScrollProgress>();
  private readonly openedTabs = new Map<
    string,
    { tabId: string; redirected: boolean }[]
  >();
  private iteration = 0;
  private readRecovery?: ReadRecovery;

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

  takeReadRecovery(): ReadRecovery | undefined {
    const recovery = this.readRecovery;
    this.readRecovery = undefined;
    return recovery;
  }

  startIteration(included: ReadonlyMap<string, string>): void {
    this.iteration++;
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
    const elementRead =
      call.toolName === "getTextContent" || call.toolName === "inspectElement";
    const { hash, tabId, ref, parsed } = fingerprint(call.args);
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

    const newTabArgs =
      call.toolName === "newTab"
        ? newTabTool.argsSchema.safeParse(parsed).data
        : undefined;
    const entryUrl = newTabArgs ? new URL(newTabArgs.url).href : undefined;
    const opened = entryUrl ? this.openedTabs.get(entryUrl) : undefined;
    if (opened && !newTabArgs?.separateCopy) {
      const existing = opened.findLast(({ tabId }) => this.getEvidence(tabId));
      if (existing) {
        const kind = existing.redirected ? "NO_PROGRESS_LIMIT" : "NO_PROGRESS";
        existing.redirected = true;
        return toolFailure(
          kind,
          `no tab opened; ${existing.tabId} was already opened for this URL`,
          `Resume on the existing tab with getAriaSnapshot(${JSON.stringify({ tabId: existing.tabId })}).`,
        );
      }
    }

    if (tabId && call.toolName === "scroll") {
      const progress = this.scrolls.get(tabId) ?? { attempts: 0 };
      this.scrolls.set(tabId, progress);
      const attempts = ++progress.attempts;
      if (attempts >= 3)
        return toolFailure(
          attempts === 3 ? "NO_PROGRESS" : "NO_PROGRESS_LIMIT",
          "repeated scroll without new page evidence",
          "Use findElements with a section title or field label. If retrieving content that loads on scroll, check for a changed snapshot or viewport first. Otherwise report the blocker.",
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
      if (entryUrl && result.evidence?.purpose === "navigation") {
        const tabs = opened ?? [];
        tabs.push({ tabId: result.evidence.tabId, redirected: false });
        this.openedTabs.set(entryUrl, tabs);
      }
      if (tabId && mutation) {
        this.reads.delete(tabId);
        if (this.readRecovery?.tabId === tabId) this.readRecovery = undefined;
        if (call.toolName !== "scroll" && call.toolName !== "scrollIntoView")
          this.scrolls.delete(tabId);
      }
      if (elementRead && tabId && ref !== undefined) {
        const noProgress = this.recordElementRead(
          call.toolName,
          tabId,
          ref,
          result,
        );
        if (noProgress) return noProgress;
      }

      const pending =
        tabId && call.toolName === "getAriaSnapshot"
          ? this.verify.get(tabId)
          : undefined;

      const observation = result.evidence;
      if (observation && isRecoverySnapshot(observation)) {
        if (observation.signature !== undefined)
          this.recordScrollEvidence(
            observation.tabId,
            "snapshot",
            JSON.stringify([
              observation.documentUrl,
              observation.signature.toString(),
            ]),
          );
      } else if (
        observation?.purpose === "screenshot" &&
        observation.viewportSignature !== undefined
      ) {
        this.recordScrollEvidence(
          observation.tabId,
          "viewport",
          observation.viewportSignature,
        );
      }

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
          return result;
        }
      }

      if (
        (observation?.purpose === "search" ||
          observation?.purpose === "snapshot") &&
        observation.signature !== undefined
      ) {
        const key = JSON.stringify([
          observation.purpose,
          observation.documentUrl,
          observation.signature.toString(),
        ]);
        const noProgress = this.recordRead(
          observation.tabId,
          key,
          observation.signature,
          `${call.toolName} keeps returning the same page evidence`,
          "Do not repeat the read. Use the current refs to follow a relevant authorized, reversible link, change strategy, or report the blocker.",
          2,
          observation.purpose === "search" ? "findElements" : undefined,
        );
        if (noProgress?.kind === "NO_PROGRESS_LIMIT")
          return { ok: false, error: noProgress };
        if (noProgress) {
          // A fresh observation can invalidate prior refs even when its contents
          // are unchanged. Keep the current refs available alongside the warning.
          return {
            ...result,
            value: [
              ...result.value,
              {
                type: "text",
                content: `${noProgress.message} (${noProgress.hint})`,
              },
            ],
          };
        }
      }
    } else if (result.error instanceof ToolFailure) {
      const miss = result.evidence;
      if (result.error.kind === "NO_MATCH" && miss?.purpose === "search-miss") {
        const noProgress = this.recordRead(
          miss.tabId,
          JSON.stringify(["search-miss", miss.snapshotId, miss.queryKey]),
          0n,
          "findElements keeps missing on the same observation",
          "Do not repeat the search. Use the current snapshot to follow a relevant link or report the blocker.",
          2,
          "findElements",
        );
        return noProgress ? { ...result, error: noProgress } : result;
      }

      const evidence = tabId ? this.getEvidence(tabId) : undefined;
      const state = evidenceKey(evidence);
      const count = unchanged ? previous.count + 1 : 1;

      this.failures.set(key, {
        evidence: state,
        count: result.error.kind === "ACCESS_DENIED" ? 2 : count,
      });

      if (tabId && mutation && result.error.kind === "ACTION_UNCERTAIN") {
        this.reads.delete(tabId);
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

  private recordScrollEvidence<K extends "snapshot" | "viewport">(
    tabId: string,
    source: K,
    signature: NonNullable<ScrollProgress[K]>,
  ) {
    const progress = this.scrolls.get(tabId) ?? { attempts: 0 };
    if (progress[source] !== undefined && progress[source] !== signature)
      progress.attempts = 0;
    progress[source] = signature;
    this.scrolls.set(tabId, progress);
  }

  private recordElementRead(
    toolName: string,
    tabId: string,
    ref: string,
    result: Extract<ToolResult, { ok: true }>,
  ): ToolResult | undefined {
    // A snapshot refresh can change the ID without changing the element ref.
    const noProgress = this.recordRead(
      tabId,
      `${toolName}:${ref}`,
      Bun.hash(JSON.stringify(result.value)),
      `${toolName} keeps returning the same result for the same element`,
      toolName === "getTextContent"
        ? "Use the current snapshot to follow a relevant link or leave the wrong page. Reading the same element again will not reveal the destination."
        : "Use the existing result and take a different authorized step, or report the blocker.",
      3,
      toolName === "getTextContent" ? "getTextContent" : undefined,
    );
    if (noProgress) return { ok: false, error: noProgress };
  }

  private recordRead(
    tabId: string,
    key: string,
    output: bigint,
    target: string,
    nextStep: string,
    warnAfter = 3,
    recoveryTool?: ReadRecovery["toolName"],
  ): ToolFailure | undefined {
    const reads = this.reads.get(tabId) ?? new Map<string, ReadProgress>();
    this.reads.set(tabId, reads);
    const previous = reads.get(key);
    if (previous?.output !== output) {
      reads.set(key, { output, count: 1 });
      return;
    }

    if (++previous.count < warnAfter) return;
    // Give the model a chance to act on the warning, even for batched calls.
    if (
      previous.count >= warnAfter + 2 &&
      previous.warnedAt !== undefined &&
      this.iteration > previous.warnedAt
    ) {
      return new ToolFailure(
        "NO_PROGRESS_LIMIT",
        target,
        "Stopped because repeated reads did not advance the task.",
      );
    }
    if (previous.warnedAt === undefined) {
      previous.warnedAt = this.iteration;
      if (recoveryTool) this.readRecovery = { tabId, toolName: recoveryTool };
    }
    return new ToolFailure("NO_PROGRESS", target, nextStep);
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
    const tabId =
      parsed &&
      typeof parsed === "object" &&
      "tabId" in parsed &&
      typeof parsed.tabId === "string"
        ? parsed.tabId
        : undefined;
    const ref =
      parsed &&
      typeof parsed === "object" &&
      "ref" in parsed &&
      typeof parsed.ref === "string"
        ? parsed.ref
        : undefined;
    const canonical = JSON.stringify(parsed, (_, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
          )
        : value,
    );
    return { hash: Bun.hash(canonical ?? ""), tabId, ref, parsed };
  } catch {
    return { hash: Bun.hash("") };
  }
}
