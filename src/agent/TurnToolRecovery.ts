import { browserDebug } from "@/core/browserDebug";
import type { ToolCall } from "@/core/messages";
import { ToolFailure } from "@/core/toolFailure";
import type { ObservationState } from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";
import {
  classifyBrowserCall,
  type RecoveryCall,
  recoveryDiagnostic,
} from "./browserCalls";
import { NavigationRecovery } from "./NavigationRecovery";
import { type RecoverySignal, recoverySignal } from "./recoverySignals";
import { TurnLoopRecovery } from "./TurnLoopRecovery";
import { TurnVerification, verificationWarning } from "./TurnVerification";

type DocumentProgress = {
  reads: Map<string, { output?: bigint; count: number }>;
  candidates: Map<bigint, Set<string>>;
  misses: Set<string>;
  facts: Set<bigint>;
  text: Set<bigint>;
  controls: Map<string, bigint>;
  scrolls: number;
  viewport?: bigint;
  overview?: bigint;
};

const readHint =
  "Try a different or broader query, or read a returned candidate (use section mode for a heading). Use the current whole-page snapshot to follow a known authorized link. If it is missing or stale, take a fresh getAriaSnapshot.";

export class TurnToolRecovery {
  private readonly loops = new TurnLoopRecovery();
  private readonly navigation = new NavigationRecovery();
  private readonly verification: TurnVerification;
  private readonly documents = new Map<string, DocumentProgress>();
  private readonly failures = new Map<
    string,
    { context: string; count: number }
  >();
  private readonly opened = new Map<string, string[]>();
  private readonly queriesInBatch = new Set<string>();
  private readonly guardedSearchBatches = new Set<string>();
  private readonly refreshProbes = new Set<string>();
  private readonly advancedTabs = new Set<string>();
  private readonly blockedTabs = new Set<string | undefined>();
  private included: ReadonlyMap<string, string> = new Map();

  constructor(
    private readonly lookup: (tabId: string) => ObservationState | undefined,
    resumedTabs: Iterable<string> = [],
  ) {
    this.verification = new TurnVerification(lookup, resumedTabs);
  }

  get verificationSnapshots() {
    return this.verification.snapshots;
  }

  get handoff() {
    return this.loops.handoff.map((episode) => {
      if (!episode.tabId || !episode.key.startsWith("cycle:")) return episode;
      const state = this.lookup(episode.tabId);
      const branches = this.navigation.branches(
        episode.tabId,
        state?.document?.route,
        state?.snapshotId,
      );
      return { ...episode, branches };
    });
  }

  startIteration(included: ReadonlyMap<string, string>): void {
    this.included = included;
    this.queriesInBatch.clear();
    this.guardedSearchBatches.clear();
    this.refreshProbes.clear();
    this.advancedTabs.clear();
    this.blockedTabs.clear();
    this.loops.start();
    for (const tabId of this.verification.start(included))
      this.loops.clear(`verify:${tabId}`);
  }

  finishIteration(): ToolFailure | undefined {
    const verification = this.verification.snapshots;
    return this.loops.finish(
      ({ scope, tabId }) =>
        !!tabId &&
        ((scope.kind === "verification" && !!verification.get(tabId)) ||
          (scope.kind === "retry" &&
            this.lookup(tabId)?.snapshotId !== this.included.get(tabId) &&
            !!this.lookup(tabId)?.snapshotId)),
      ({ tabId }) =>
        !!tabId &&
        !this.blockedTabs.has(tabId) &&
        this.advancedTabs.size > 0 &&
        !this.advancedTabs.has(tabId),
    );
  }

  async execute(
    call: ToolCall,
    run: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const intent = classifyBrowserCall(call, this.lookup);
    const { tabId, query, wholeSnapshot } = intent;
    const affected = this.verification.blocked(intent);
    if (affected.length) {
      for (const tabId of affected) {
        this.blockedTabs.add(tabId);
        this.loops.stall({
          key: `verify:${tabId}`,
          tabId,
          warning: verificationWarning,
          scope: { kind: "verification" },
        });
      }
      return this.block(intent, verificationWarning, "verification");
    }

    const document = tabId
      ? this.progress(tabId, intent.document?.route)
      : undefined;
    const context = this.context(intent, document);
    const batchKey = query && `${tabId}:${intent.document?.route}:${query}`;
    const refresh = wholeSnapshot && this.verification.requiresSnapshot(tabId);
    if (!refresh) {
      const blocked = this.guard(intent, document, context, batchKey);
      if (blocked) return blocked;
    }
    if (batchKey) this.queriesInBatch.add(batchKey);
    if (document && intent.scroll) document.scrolls++;

    const accepted = this.verification.acceptedFor(intent);
    browserDebug("recovery.dispatch", {
      ...recoveryDiagnostic(intent),
      reason: refresh ? "verification-read" : "allowed",
    });
    const result = await run();
    const target =
      result.evidence && "tabId" in result.evidence
        ? result.evidence.tabId
        : tabId;
    const signal = recoverySignal(
      intent,
      result,
      target ? this.lookup(target) : undefined,
    );
    if (result.ok) {
      this.verification.consume(accepted);
      this.verification.observe(intent, result.evidence);
      this.failures.delete(intent.key);
      if (intent.entry && signal.kind === "navigation" && target) {
        const opened = this.opened.get(intent.entry) ?? [];
        opened.push(target);
        this.opened.set(intent.entry, opened);
      }
    } else if (
      tabId &&
      intent.mutation &&
      signal.failure?.kind === "ACTION_UNCERTAIN"
    ) {
      this.verification.consume(accepted);
      this.verification.uncertain(tabId);
    }
    if (!result.ok && signal.failure && signal.kind !== "search-miss") {
      const previous = this.failures.get(intent.key);
      const currentContext = this.context(intent, document);
      const count = previous?.context === context ? previous.count + 1 : 1;
      this.failures.set(intent.key, {
        context: currentContext,
        count: signal.failure.kind === "ACCESS_DENIED" ? 2 : count,
      });
      if (signal.failure.kind === "INVALID_ARGS" && count >= 2) {
        this.retry(intent, currentContext, signal.failure);
      }
    }
    return this.record(intent, signal, result, refresh);
  }

  private guard(
    call: RecoveryCall,
    document: DocumentProgress | undefined,
    context: string,
    batchKey?: string,
  ) {
    const { tabId, entry, query, readKey, name } = call;
    const route = call.document?.route;
    const existing =
      entry &&
      !call.separateCopy &&
      this.opened.get(entry)?.findLast((id) => this.lookup(id));
    if (entry && existing) {
      return this.block(
        call,
        this.loops.stall({
          key: `open:${entry}`,
          tabId: existing,
          warning: new ToolFailure(
            "NO_PROGRESS",
            `no tab opened; ${existing} was already opened for this URL`,
            `Resume on the existing tab with getAriaSnapshot(${JSON.stringify({ tabId: existing })}).`,
          ),
          scope: { kind: "open", entry },
        }),
        "duplicate-tab",
      );
    }
    if (tabId && call.scroll && document && document.scrolls >= 2) {
      return this.block(
        call,
        this.loops.stall({
          key: `scroll:${tabId}:${route}`,
          tabId,
          warning: new ToolFailure(
            "NO_PROGRESS",
            "repeated scroll without new page evidence",
            "Use findElements or read a relevant section. If content loads on scroll, check for a changed snapshot or viewport first.",
          ),
          scope: { kind: "scroll", route },
        }),
        "scroll",
      );
    }
    const searchScope = `${tabId}:${route}`;
    if (
      batchKey &&
      this.guardedSearchBatches.has(searchScope) &&
      this.queriesInBatch.has(batchKey)
    ) {
      return this.block(
        call,
        new ToolFailure(
          "NO_PROGRESS",
          "duplicate queued search",
          "Use the existing result or try a different query or candidate.",
        ),
        "search-batch-repeat",
      );
    }
    for (const { tabId: affected, scope, warning } of this.loops.current) {
      if (tabId !== affected) continue;
      if (
        scope.kind === "read" &&
        scope.tool === name &&
        sameRoute(scope.route, route)
      ) {
        if (query) this.guardedSearchBatches.add(searchScope);
        if (readKey && scope.keys.has(readKey)) {
          const scrollStalled = [...this.loops.current].some(
            (episode) =>
              episode.scope.kind === "scroll" &&
              episode.tabId === tabId &&
              episode.shown,
          );
          if (
            call.wholeSnapshot &&
            tabId &&
            (!call.snapshotId || scrollStalled) &&
            !this.refreshProbes.has(tabId)
          ) {
            this.refreshProbes.add(tabId);
            continue;
          }
          return this.block(call, warning, "read-repeat");
        }
        if (query && batchKey) {
          const prefix = `${tabId}:${route}:`;
          const dispatched = [...this.queriesInBatch].filter((key) =>
            key.startsWith(prefix),
          );
          // Give queued alternatives room without letting an arbitrarily large batch spend retries.
          if (dispatched.length >= 4)
            return this.block(call, warning, "search-batch-limit");
        }
      }
      if (scope.kind === "retry" && scope.callKey === call.key) {
        const shown =
          tabId &&
          this.included.get(tabId) === call.snapshotId &&
          call.snapshotId;
        if (!shown || scope.context === context) {
          return this.block(call, warning, "unchanged-retry");
        }
      }
    }
    const failure = this.failures.get(call.key);
    if (failure?.context === context && failure.count >= 2) {
      return this.block(call, this.retry(call, context), "repeat-failure");
    }
  }

  private record(
    call: RecoveryCall,
    signal: RecoverySignal,
    result: ToolResult,
    verificationRead: boolean,
  ): ToolResult {
    const { tabId, route, kind, readKey, live } = signal;
    if (!tabId) {
      if (result.ok) this.loops.clear(`retry:${call.key}`);
      return result;
    }
    const document = this.progress(tabId, route);
    const transition = signal.transition;
    const navigated =
      !!transition && transition.from.route !== transition.to.route;
    let sourceProgress = false;
    if (live) {
      for (const fact of signal.facts) {
        if (document.facts.has(fact)) continue;
        document.facts.add(fact);
        sourceProgress = true;
      }
    }
    const novelText =
      signal.text !== undefined && !document.text.has(signal.text);
    if (signal.text !== undefined) document.text.add(signal.text);
    const control =
      signal.output !== undefined &&
      live &&
      (kind === "control-state" || signal.readback);
    const controlKey = `${call.name}:${call.target ?? call.key}`;
    const oldControl = document.controls.get(controlKey);
    const changedControl =
      control &&
      oldControl !== signal.output &&
      (oldControl !== undefined || signal.readback);
    if (control && signal.output !== undefined)
      document.controls.set(controlKey, signal.output);
    if (changedControl) document.reads.clear();
    const overview = live ? signal.whole?.signature : undefined;
    const changedOverview =
      overview !== undefined &&
      document.overview !== undefined &&
      overview !== document.overview;
    const changedView =
      changedOverview ||
      (signal.viewport !== undefined &&
        document.viewport !== undefined &&
        signal.viewport !== document.viewport);
    if (changedOverview) {
      document.misses.clear();
      document.candidates.clear();
      document.reads.clear();
    }
    if (overview !== undefined) document.overview = overview;
    if (signal.viewport !== undefined) document.viewport = signal.viewport;
    if (changedView || changedControl || navigated) {
      document.scrolls = 0;
      if (call.tabId)
        this.progress(call.tabId, call.document?.route).scrolls = 0;
    }
    const cycle = this.navigation.observe(
      tabId,
      signal,
      sourceProgress || changedControl,
    );
    if (cycle === "recurrent") {
      this.loops.stall({
        key: `cycle:${tabId}`,
        tabId,
        warning: new ToolFailure(
          "NO_PROGRESS",
          "the same navigation cycle returned without new facts or changed controls",
          "Check the current whole-page snapshot for an untried link. Use the known branches below if available; do not guess a destination.",
        ),
        scope: { kind: "cycle" },
      });
    }
    if (cycle === "escaped" || sourceProgress || changedControl)
      this.loops.clear(`cycle:${tabId}`);

    const novelCandidate =
      live &&
      kind === "search" &&
      signal.output !== undefined &&
      !document.candidates.has(signal.output);
    const advanced =
      navigated ||
      sourceProgress ||
      novelText ||
      novelCandidate ||
      changedView ||
      changedControl;
    if (advanced) {
      this.advancedTabs.add(tabId);
      browserDebug("recovery.progress", {
        ...recoveryDiagnostic(call),
        navigation: navigated,
        sourceProgress,
        novelText,
        novelCandidate,
        changedView,
        changedControl,
      });
    }
    for (const { key, tabId: affected, scope } of this.loops.current) {
      if (affected !== tabId) continue;
      if (
        (scope.kind === "open" && ((signal.whole && live) || navigated)) ||
        (scope.kind === "scroll" && advanced) ||
        (scope.kind === "retry" &&
          (navigated ||
            (result.ok && call.name === scope.tool && !signal.whole))) ||
        (scope.kind === "read" &&
          (navigated ||
            (sameRoute(scope.route, route) &&
              (novelText ||
                novelCandidate ||
                changedControl ||
                changedOverview ||
                (scope.tool !== "findElements" &&
                  (sourceProgress || changedView))))))
      ) {
        this.loops.clear(key);
        if (scope.kind === "scroll")
          this.progress(tabId, scope.route).scrolls = 0;
        if (scope.kind === "retry") this.failures.delete(scope.callKey);
      }
    }
    if (
      !readKey ||
      verificationRead ||
      (signal.output === undefined && kind !== "search-miss")
    )
      return result;
    return this.recordRead(call, signal, document, readKey, result);
  }

  private recordRead(
    call: RecoveryCall,
    signal: RecoverySignal,
    document: DocumentProgress,
    key: string,
    result: ToolResult,
  ): ToolResult {
    const { kind, output, tabId, route } = signal;
    let converged: Set<string> | undefined;
    if (kind === "search" && output !== undefined) {
      converged = document.candidates.get(output) ?? new Set();
      document.candidates.set(output, converged);
    }
    if (kind === "search-miss") converged = document.misses;
    const differentQuery = converged?.size && !converged.has(key);
    converged?.add(key);
    const previous = document.reads.get(key);
    const count =
      previous && previous.output === output ? previous.count + 1 : 1;
    document.reads.set(key, { output, count });
    const search = kind === "search" || kind === "search-miss";
    const threshold = search || kind === "snapshot" ? 2 : 3;
    if (count < threshold && (converged?.size ?? 0) < 4) {
      return differentQuery && result.ok
        ? addHint(
            result,
            "This different query returned the same candidates. Read a relevant candidate or try a broader query or different source.",
          )
        : result;
    }
    if (search)
      this.guardedSearchBatches.add(`${tabId}:${call.document?.route}`);
    const warning = this.loops.stall({
      key: `read:${tabId}:${route}:${call.name}`,
      tabId,
      warning: new ToolFailure(
        "NO_PROGRESS",
        `${call.name} keeps returning the same page evidence`,
        readHint,
      ),
      scope: {
        kind: "read",
        route,
        tool: call.name,
        keys: new Set([key, ...(converged ?? [])]),
      },
    });
    return result.ok && (search || kind === "snapshot")
      ? addHint(result, `${warning.message}. ${warning.hint}`)
      : { ok: false, error: warning, evidence: result.evidence };
  }

  private retry(call: RecoveryCall, context: string, correction?: ToolFailure) {
    return this.loops.stall({
      key: `retry:${call.key}`,
      tabId: call.tabId,
      warning:
        correction ??
        new ToolFailure(
          "NO_PROGRESS",
          "repeated tool failure",
          "Get fresh evidence, correct the arguments using the tool schema and validation feedback, or change strategy.",
        ),
      scope: { kind: "retry", callKey: call.key, context, tool: call.name },
    });
  }

  private context(call: RecoveryCall, document?: DocumentProgress) {
    return `${call.document?.route ?? ""}/${document?.overview ?? ""}`;
  }

  private progress(tabId: string, route?: bigint): DocumentProgress {
    const key = `${tabId}:${route ?? ""}`;
    const existing = this.documents.get(key);
    if (existing) return existing;
    const document: DocumentProgress = {
      reads: new Map(),
      candidates: new Map(),
      misses: new Set(),
      facts: new Set(),
      text: new Set(),
      controls: new Map(),
      scrolls: 0,
    };
    this.documents.set(key, document);
    return document;
  }

  private block(
    call: RecoveryCall,
    warning: ToolFailure,
    reason: string,
  ): ToolResult {
    this.blockedTabs.add(call.tabId);
    browserDebug("recovery.blocked", { ...recoveryDiagnostic(call), reason });
    return { ok: false, error: warning };
  }
}

function sameRoute(a?: bigint, b?: bigint): boolean {
  // An absent route is useful only for non-browser callers and legacy mocks.
  return a === undefined || b === undefined || a === b;
}

function addHint(
  result: Extract<ToolResult, { ok: true }>,
  content: string,
): ToolResult {
  return { ...result, value: [...result.value, { type: "text", content }] };
}
