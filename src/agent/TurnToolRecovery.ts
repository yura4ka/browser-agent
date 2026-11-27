import { browserDebug } from "@/core/browserDebug";
import type { ToolCall } from "@/core/messages";
import { ToolFailure } from "@/core/toolFailure";
import { elementSearchKey } from "@/services/browser/BrowserObservations";
import {
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import { newTabTool } from "@/tools/tools/browser/newTabTool";
import {
  findElementsArgsSchema,
  observationArgsSchema,
  selectOptionArgsSchema,
} from "@/tools/tools/browser/schemas";
import { selectOptionExample } from "@/tools/tools/browser/selectOptionTool";
import type { ToolResult } from "@/tools/types";
import { isBrowserMutation } from "./browserCalls";
import { TurnLoopRecovery } from "./TurnLoopRecovery";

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
  queries?: Set<string>;
};

type ScrollProgress = {
  attempts: number;
  snapshot?: string;
  viewport?: bigint;
};

function searchRefinement(
  originalKey: string,
  candidate: unknown,
): string | undefined {
  const after = findElementsArgsSchema.safeParse(candidate);
  if (!after.success) return;
  const key = elementSearchKey(after.data);
  const [scope, role, text] = JSON.parse(originalKey);
  const [nextScope, nextRole, nextText] = JSON.parse(key);
  if ((scope && !nextScope) || (role && !nextRole) || (text && !nextText))
    return;
  if (nextText && nextText !== text) {
    // A specific replacement label can be useful, but shortening the old
    // phrase alone just broadens the search.
    if (!text?.includes(nextText)) return key;
    return;
  }
  if ((!scope && nextScope) || (!role && nextRole)) return key;
}

function observationReadKey(observation: {
  purpose: "search" | "snapshot";
  documentUrl: string;
  signature?: bigint;
}): string {
  return JSON.stringify([
    observation.purpose,
    observation.documentUrl,
    observation.signature?.toString(),
  ]);
}

function searchCall(call: ToolCall) {
  if (call.toolName !== "findElements") return;
  const search = findElementsArgsSchema.safeParse(
    fingerprint(call.args).parsed,
  );
  if (!search.success) return;
  const queryKey = elementSearchKey(search.data);
  return { queryKey, batchKey: JSON.stringify([search.data.tabId, queryKey]) };
}

export class TurnToolRecovery {
  private readonly loops = new TurnLoopRecovery(
    (tabId, snapshotId) => this.getEvidence(tabId)?.snapshotId === snapshotId,
  );
  private readonly failures = new Map<
    string,
    {
      evidence: string;
      count: number;
      kind: ToolFailure["kind"];
    }
  >();
  private readonly verify = new Map<string, Verification>();
  private readonly reads = new Map<string, Map<string, ReadProgress>>();
  private readonly scrolls = new Map<string, ScrollProgress>();
  private readonly openedTabs = new Map<string, { tabId: string }[]>();
  private readonly observed = new Map<string, Set<string>>();
  private readonly searchesInBatch = new Set<string>();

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

  get verificationSnapshots(): ReadonlyMap<string, string | undefined> {
    return new Map(
      [...this.verify].map(([tabId, pending]) => [tabId, pending.refreshed]),
    );
  }

  get handoff() {
    return this.loops.handoff;
  }

  finishIteration(): ToolFailure | undefined {
    return this.loops.finish();
  }

  startIteration(included: ReadonlyMap<string, string>): void {
    this.searchesInBatch.clear();
    this.loops.start(included);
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
      this.loops.resolve(`verify:${tabId}`);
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
    const blocked = this.loops.block(call);
    if (blocked) return { ok: false, error: blocked };
    const search = searchCall(call);
    if (search) this.searchesInBatch.add(search.batchKey);
    const result = await this.executeGuarded(call, run);
    this.loops.observe(call, result, this.recordNovelEvidence(call, result));
    return result;
  }

  private async executeGuarded(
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
      const warning = new ToolFailure(
        "VERIFY_REQUIRED",
        "previous tab action",
        "Take an unscoped getAriaSnapshot of the affected tab and verify the expected result before acting again. If it is unavailable, ask the user before retrying.",
      );
      for (const affectedTab of resumed ? this.resumed : tabId ? [tabId] : []) {
        this.loops.stall({
          key: `verify:${affectedTab}`,
          tabId: affectedTab,
          warning,
          limit: "RETRY_LIMIT",
          blocks: (candidate) =>
            this.verify.has(affectedTab) &&
            ((this.resumed.has(affectedTab) &&
              (isBrowserMutation(candidate.toolName) ||
                candidate.toolName === "newTab")) ||
              (isBrowserMutation(candidate.toolName) &&
                fingerprint(candidate.args).tabId === affectedTab)),
          accepts: () => false,
          canRefresh: true,
        });
      }
      return { ok: false, error: warning };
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
        const warning = new ToolFailure(
          "NO_PROGRESS",
          `no tab opened; ${existing.tabId} was already opened for this URL`,
          `Resume on the existing tab with getAriaSnapshot(${JSON.stringify({ tabId: existing.tabId })}).`,
        );
        return {
          ok: false,
          error: this.loops.stall({
            key: `open:${entryUrl}`,
            tabId: existing.tabId,
            warning,
            limit: "NO_PROGRESS_LIMIT",
            blocks: (candidate) => {
              if (candidate.toolName !== "newTab") return false;
              const args = newTabTool.argsSchema.safeParse(
                fingerprint(candidate.args).parsed,
              ).data;
              return (
                !!args &&
                !args.separateCopy &&
                new URL(args.url).href === entryUrl &&
                !!this.getEvidence(existing.tabId)
              );
            },
            accepts: (candidate, result) =>
              result.ok &&
              (this.isNavigation(candidate, result, existing.tabId) ||
                (!!result.evidence &&
                  isRecoverySnapshot(result.evidence) &&
                  result.evidence.tabId === existing.tabId)),
          }),
        };
      }
    }

    if (tabId && call.toolName === "scroll") {
      const progress = this.scrolls.get(tabId) ?? { attempts: 0 };
      this.scrolls.set(tabId, progress);
      if (++progress.attempts >= 3) {
        const warning = new ToolFailure(
          "NO_PROGRESS",
          "repeated scroll without new page evidence",
          "Use findElements with a section title or field label. If retrieving content that loads on scroll, check for a changed snapshot or viewport first. Otherwise report the blocker.",
        );
        return {
          ok: false,
          error: this.loops.stall({
            key: `scroll:${tabId}`,
            tabId,
            warning,
            limit: "NO_PROGRESS_LIMIT",
            blocks: (candidate) =>
              ["scroll", "scrollIntoView"].includes(candidate.toolName) &&
              fingerprint(candidate.args).tabId === tabId,
            accepts: (candidate, result, novel) =>
              this.isNavigation(candidate, result, tabId) ||
              (result.ok &&
                novel &&
                fingerprint(candidate.args).tabId === tabId),
          }),
        };
      }
    }

    const previous = this.failures.get(key);

    const unchanged =
      previous &&
      previous.evidence ===
        evidenceKey(tabId ? this.getEvidence(tabId) : undefined);

    if (unchanged && previous.count >= 2) {
      const warning = new ToolFailure(
        "NO_PROGRESS",
        "repeated tool failure",
        "Get fresh evidence, change strategy, or ask the user.",
      );
      return {
        ok: false,
        error: this.loops.stall({
          key: `retry:${key}`,
          tabId,
          warning,
          limit: "RETRY_LIMIT",
          blocks: (candidate) =>
            candidate.toolName === call.toolName &&
            fingerprint(candidate.args).hash === hash,
          probe: (_candidate, snapshotIncluded) =>
            snapshotIncluded &&
            tabId &&
            previous.evidence !== evidenceKey(this.getEvidence(tabId))
              ? key
              : undefined,
          accepts: (candidate, result, novel) => {
            if (!result.ok) return false;
            const target = fingerprint(candidate.args).tabId;
            if (
              tabId &&
              target !== tabId &&
              result.evidence?.purpose !== "navigation"
            )
              return false;
            return (
              novel ||
              this.isNavigation(candidate, result, tabId) ||
              (!result.evidence &&
                (isBrowserMutation(candidate.toolName) ||
                  candidate.toolName === call.toolName))
            );
          },
          canRefresh: true,
        }),
      };
    }

    const result = await run();

    if (
      call.toolName === "selectOption" &&
      !result.ok &&
      result.error instanceof ToolFailure &&
      result.error.kind === "INVALID_ARGS" &&
      previous?.kind === "INVALID_ARGS"
    ) {
      const warning = new ToolFailure(
        "INVALID_ARGS",
        "selectOption needs a corrected call",
        `The incomplete call did not select anything. Make one corrected attempt: copy tabId and snapshotId from the current ARIA snapshot and use the select control's ref, not an option ref. Supply exactly one of label, value, or index. Example (replace placeholders): ${selectOptionExample}. Do not resend the incomplete call or guess a ref.`,
      );
      return {
        ok: false,
        error: this.loops.stall({
          key: "selectOption:correction",
          tabId,
          warning,
          limit: "RETRY_LIMIT",
          blocks: (candidate) => candidate.toolName === "selectOption",
          probe: (candidate) => {
            const args = selectOptionArgsSchema.safeParse(
              fingerprint(candidate.args).parsed,
            );
            if (args.success && (!tabId || args.data.tabId === tabId))
              return "correction";
          },
          accepts: (candidate, corrected, novel) =>
            this.isNavigation(candidate, corrected, tabId) ||
            (corrected.ok &&
              (candidate.toolName === "selectOption" ||
                (novel &&
                  corrected.evidence?.purpose === "search" &&
                  fingerprint(candidate.args).tabId === tabId))),
          canRefresh: true,
        }),
      };
    }

    if (result.ok) {
      this.failures.delete(key);
      if (entryUrl && result.evidence?.purpose === "navigation") {
        const tabs = opened ?? [];
        tabs.push({ tabId: result.evidence.tabId });
        this.openedTabs.set(entryUrl, tabs);
      }
      if (tabId && mutation) {
        this.reads.delete(tabId);
        if (call.toolName !== "scroll" && call.toolName !== "scrollIntoView") {
          this.observed.delete(tabId);
          this.scrolls.delete(tabId);
        }
      }
      if (elementRead && tabId && ref !== undefined) {
        const noProgress = this.recordElementRead(call, tabId, ref, result);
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
        const key = observationReadKey(observation);
        const noProgress = this.recordRead(
          observation.tabId,
          key,
          observation.signature,
          `${call.toolName} keeps returning the same page evidence`,
          observation.purpose === "search"
            ? "Do not repeat this query. Search for a specific field label, add a role, or scope to a relevant container. If the page is the wrong source, follow a relevant authorized link or report the blocker."
            : "Do not repeat the read. Use the current refs to follow a relevant authorized, reversible link, change strategy, or report the blocker.",
          2,
          observation.purpose === "search" ? observation.queryKey : undefined,
        );
        if (noProgress) {
          const warning = this.stallRead(
            call,
            observation.tabId,
            noProgress,
            key,
          );
          // A fresh observation can invalidate prior refs even when its contents
          // are unchanged. Keep the current refs available alongside the warning.
          return {
            ...result,
            value: [
              ...result.value,
              {
                type: "text",
                content: `${warning.message} (${warning.hint})`,
              },
            ],
          };
        }
      }
    } else if (result.error instanceof ToolFailure) {
      const miss = result.evidence;
      if (result.error.kind === "NO_MATCH" && miss?.purpose === "search-miss") {
        const key = JSON.stringify([
          "search-miss",
          miss.snapshotId,
          miss.queryKey,
        ]);
        const noProgress = this.recordRead(
          miss.tabId,
          key,
          0n,
          "findElements keeps missing on the same observation",
          "Do not repeat this query. Try a different field label, role, or scope, follow a relevant authorized link, or report the blocker.",
          2,
          miss.queryKey,
        );
        return noProgress
          ? {
              ...result,
              error: this.stallRead(call, miss.tabId, noProgress, key),
            }
          : result;
      }

      const evidence = tabId ? this.getEvidence(tabId) : undefined;
      const state = evidenceKey(evidence);
      const count = unchanged ? previous.count + 1 : 1;

      this.failures.set(key, {
        evidence: state,
        count: result.error.kind === "ACCESS_DENIED" ? 2 : count,
        kind: result.error.kind,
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

  private isNavigation(
    call: ToolCall,
    result: ToolResult,
    tabId?: string,
  ): boolean {
    if (!["navigate", "click"].includes(call.toolName)) return false;
    if (tabId && fingerprint(call.args).tabId !== tabId) return false;
    return (
      result.ok ||
      (result.error instanceof ToolFailure &&
        result.error.kind === "ACTION_UNCERTAIN")
    );
  }

  private recordNovelEvidence(call: ToolCall, result: ToolResult): boolean {
    if (!result.ok) return false;
    const { evidence } = result;
    const { tabId, ref } = fingerprint(call.args);
    if (!tabId) return false;
    let key: string;
    if (
      (evidence?.purpose === "search" || evidence?.purpose === "snapshot") &&
      evidence.signature !== undefined
    ) {
      key = observationReadKey(evidence);
    } else if (
      evidence?.purpose === "screenshot" &&
      evidence.viewportSignature !== undefined
    ) {
      key = `viewport:${evidence.viewportSignature}`;
    } else if (
      ref &&
      ["getTextContent", "inspectElement"].includes(call.toolName)
    ) {
      key = `${call.toolName}:${ref}:${Bun.hash(JSON.stringify(result.value))}`;
    } else {
      return false;
    }
    const seen = this.observed.get(tabId) ?? new Set<string>();
    this.observed.set(tabId, seen);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  private stallRead(
    call: ToolCall,
    tabId: string,
    warning: ToolFailure,
    readKey?: string,
  ): ToolFailure {
    const { toolName } = call;
    const { ref } = fingerprint(call.args);
    const searchKey = searchCall(call)?.queryKey;
    const stalledQueries = readKey
      ? this.reads.get(tabId)?.get(readKey)?.queries
      : undefined;
    const targetsTab = (candidate: ToolCall) =>
      fingerprint(candidate.args).tabId === tabId;
    return this.loops.stall({
      key: `read:${tabId}:${toolName}`,
      tabId,
      warning: new ToolFailure(
        "NO_PROGRESS",
        warning.message.replace(/^NO_PROGRESS: /, ""),
        `${warning.hint} Use the current whole-page snapshot to follow a known authorized link. If the snapshot is missing or stale, take a fresh getAriaSnapshot.`,
      ),
      limit: "NO_PROGRESS_LIMIT",
      blocks: (candidate) =>
        candidate.toolName === toolName &&
        (toolName === "getTextContent" || targetsTab(candidate)),
      allowsQueuedCall: searchKey
        ? (candidate) => {
            const search = searchCall(candidate);
            return (
              !!search &&
              !this.searchesInBatch.has(search.batchKey) &&
              !stalledQueries?.has(search.queryKey)
            );
          }
        : undefined,
      probe: (candidate, snapshotIncluded) => {
        const target = fingerprint(candidate.args);
        if (searchKey) {
          const refinement = searchRefinement(searchKey, target.parsed);
          if (refinement && !stalledQueries?.has(refinement)) return refinement;
          return;
        }
        if (toolName === "inspectElement" && target.ref !== ref)
          return target.ref;
        if (toolName !== "getAriaSnapshot") return;
        const observation = observationArgsSchema.safeParse(target.parsed).data;
        if (observation?.scopeRef) return observation.scopeRef;
        if (observation && !snapshotIncluded) return "refresh";
      },
      accepts: (candidate, result, novel) => {
        if (this.isNavigation(candidate, result, tabId)) return true;
        if (!result.ok || !novel || !targetsTab(candidate)) return false;
        if (toolName === "findElements") {
          return (
            candidate.toolName === "findElements" &&
            result.evidence?.purpose === "search"
          );
        }
        if (result.evidence?.purpose === "snapshot")
          return !result.evidence.wholePage || toolName === "getAriaSnapshot";
        return ["findElements", "getTextContent", "inspectElement"].includes(
          candidate.toolName,
        );
      },
      canRefresh: true,
      withheldTool: toolName === "getTextContent" ? toolName : undefined,
      followUpProbes: toolName === "findElements",
    });
  }

  private recordElementRead(
    call: ToolCall,
    tabId: string,
    ref: string,
    result: Extract<ToolResult, { ok: true }>,
  ): ToolResult | undefined {
    const { toolName } = call;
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
    );
    if (noProgress)
      return { ok: false, error: this.stallRead(call, tabId, noProgress) };
  }

  private recordRead(
    tabId: string,
    key: string,
    output: bigint,
    target: string,
    nextStep: string,
    warnAfter = 3,
    queryKey?: string,
  ): ToolFailure | undefined {
    const reads = this.reads.get(tabId) ?? new Map<string, ReadProgress>();
    this.reads.set(tabId, reads);
    const previous = reads.get(key);
    if (previous?.output !== output) {
      reads.set(key, {
        output,
        count: 1,
        queries: queryKey ? new Set([queryKey]) : undefined,
      });
      return;
    }

    if (queryKey) previous.queries?.add(queryKey);
    if (++previous.count < warnAfter) return;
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
