import { browserDebug } from "@/core/browserDebug";
import type { ToolCall } from "@/core/messages";
import { ToolFailure } from "@/core/toolFailure";
import type { ObservationState } from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";
import {
  type DocumentProgress,
  DocumentRecoveryProgress,
  sameRoute,
} from "./DocumentRecoveryProgress";
import { NavigationRecovery } from "./NavigationRecovery";
import { ReadRecovery } from "./ReadRecovery";
import {
  classifyBrowserCall,
  type RecoveryCall,
  recoveryDiagnostic,
} from "./recoveryCalls";
import { type RecoverySignal, recoverySignal } from "./recoverySignals";
import { type Episode, TurnLoopRecovery } from "./TurnLoopRecovery";
import { TurnVerification, verificationWarning } from "./TurnVerification";

type ObservedProgress = ReturnType<DocumentRecoveryProgress["observe"]>;

export class TurnToolRecovery {
  private readonly loops = new TurnLoopRecovery();
  private readonly navigation = new NavigationRecovery();
  private readonly reads = new ReadRecovery(this.loops);
  private readonly verification: TurnVerification;
  private readonly documents = new DocumentRecoveryProgress();
  private readonly failures = new Map<
    string,
    { context: string; count: number }
  >();
  private readonly opened = new Map<string, string[]>();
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
    this.reads.startIteration();
    this.advancedTabs.clear();
    this.blockedTabs.clear();
    this.loops.start();
    for (const tabId of this.verification.start(included))
      this.loops.clear(`verify:${tabId}`);
  }

  finishIteration(): ToolFailure | undefined {
    const verification = this.verification.snapshots;

    return this.loops.finish(
      ({ scope, tabId }) => {
        if (!tabId) return false;
        if (scope.kind === "verification") return !!verification.get(tabId);
        if (scope.kind !== "retry") return false;

        const currentSnapshot = this.lookup(tabId)?.snapshotId;
        return (
          !!currentSnapshot && currentSnapshot !== this.included.get(tabId)
        );
      },
      ({ tabId }) => {
        if (!tabId || this.blockedTabs.has(tabId)) return false;
        const anyTabAdvanced = this.advancedTabs.size > 0;
        const affectedTabAdvanced = this.advancedTabs.has(tabId);
        return anyTabAdvanced && !affectedTabAdvanced;
      },
    );
  }

  async execute(
    call: ToolCall,
    run: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const intent = classifyBrowserCall(call, this.lookup);
    const { tabId, wholeSnapshot } = intent;
    const verificationBlock = this.guardVerification(intent);
    if (verificationBlock) return verificationBlock;

    const document = tabId
      ? this.documents.forDocument(tabId, intent.document?.route)
      : undefined;

    const dispatchContext = this.context(intent, document);

    const isVerificationRefresh =
      wholeSnapshot && this.verification.requiresSnapshot(tabId);

    if (!isVerificationRefresh) {
      const blocked = this.guard(intent, document, dispatchContext);
      if (blocked) return blocked;
    }

    this.markDispatched(intent, document);

    const accepted = this.verification.acceptedFor(intent);
    browserDebug("recovery.dispatch", {
      ...recoveryDiagnostic(intent),
      reason: isVerificationRefresh ? "verification-read" : "allowed",
    });

    const result = await run();

    const targetTab =
      result.evidence && "tabId" in result.evidence
        ? result.evidence.tabId
        : tabId;

    const signal = recoverySignal(
      intent,
      result,
      targetTab ? this.lookup(targetTab) : undefined,
    );

    this.updateVerification(intent, result, signal, accepted);
    this.updateFailureHistory(
      intent,
      result,
      signal,
      document,
      dispatchContext,
    );

    if (result.ok) this.recordOpenedTab(intent, signal);
    return this.record(intent, signal, result, isVerificationRefresh);
  }

  private guardVerification(call: RecoveryCall): ToolResult | undefined {
    const affectedTabs = this.verification.blocked(call);
    if (!affectedTabs.length) return;

    for (const tabId of affectedTabs) {
      this.blockedTabs.add(tabId);
      this.loops.stall({
        key: `verify:${tabId}`,
        tabId,
        warning: verificationWarning,
        scope: { kind: "verification" },
      });
    }
    return this.block(call, verificationWarning, "verification");
  }

  private markDispatched(
    call: RecoveryCall,
    document: DocumentProgress | undefined,
  ): void {
    this.reads.dispatched(call);
    if (document && call.scroll) document.scrolls++;
  }

  private updateVerification(
    call: RecoveryCall,
    result: ToolResult,
    signal: RecoverySignal,
    accepted: string[],
  ): void {
    if (result.ok) {
      this.verification.consume(accepted);
      this.verification.observe(call, result.evidence);
      return;
    }

    const { tabId, mutation } = call;
    const actionUncertain = signal.failure?.kind === "ACTION_UNCERTAIN";
    if (!tabId || !mutation || !actionUncertain) return;

    this.verification.consume(accepted);
    this.verification.uncertain(tabId);
  }

  private updateFailureHistory(
    call: RecoveryCall,
    result: ToolResult,
    signal: RecoverySignal,
    document: DocumentProgress | undefined,
    dispatchContext: string,
  ): void {
    if (result.ok) {
      this.failures.delete(call.key);
      return;
    }

    const { failure, kind } = signal;
    if (!failure || kind === "search-miss") return;

    const previous = this.failures.get(call.key);
    const sameDispatchContext = previous?.context === dispatchContext;
    const currentContext = this.context(call, document);
    const count = sameDispatchContext ? previous.count + 1 : 1;

    this.failures.set(call.key, {
      context: currentContext,
      count: failure.kind === "ACCESS_DENIED" ? 2 : count,
    });

    if (failure.kind === "INVALID_ARGS" && count >= 2) {
      this.retry(call, currentContext, failure);
    }
  }

  private recordOpenedTab(call: RecoveryCall, signal: RecoverySignal): void {
    const { entry } = call;
    const { tabId, kind } = signal;
    if (!entry || !tabId || kind !== "navigation") return;

    const opened = this.opened.get(entry) ?? [];
    opened.push(tabId);
    this.opened.set(entry, opened);
  }

  private guard(
    call: RecoveryCall,
    document: DocumentProgress | undefined,
    context: string,
  ): ToolResult | undefined {
    const duplicateTab = this.guardDuplicateTab(call);
    if (duplicateTab) return duplicateTab;

    const repeatedScroll = this.guardRepeatedScroll(call, document);
    if (repeatedScroll) return repeatedScroll;

    const duplicateSearch = this.reads.guardBatch(call);
    if (duplicateSearch)
      return this.block(call, duplicateSearch, "search-batch-repeat");

    const activeEpisode = this.guardActiveEpisodes(call, context);
    if (activeEpisode) return activeEpisode;

    const failure = this.failures.get(call.key);
    const repeatedFailure = failure?.context === context && failure.count >= 2;
    if (repeatedFailure) {
      return this.block(call, this.retry(call, context), "repeat-failure");
    }
  }

  private guardDuplicateTab(call: RecoveryCall): ToolResult | undefined {
    const { entry, separateCopy } = call;
    if (!entry || separateCopy) return;

    const existingTab = this.opened
      .get(entry)
      ?.findLast((id) => this.lookup(id));
    if (!existingTab) return;

    return this.block(
      call,
      this.loops.stall({
        key: `open:${entry}`,
        tabId: existingTab,
        warning: new ToolFailure(
          "NO_PROGRESS",
          `no tab opened; ${existingTab} was already opened for this URL`,
          `Resume on the existing tab with getAriaSnapshot(${JSON.stringify({ tabId: existingTab })}).`,
        ),
        scope: { kind: "open", entry },
      }),
      "duplicate-tab",
    );
  }

  private guardRepeatedScroll(
    call: RecoveryCall,
    document: DocumentProgress | undefined,
  ): ToolResult | undefined {
    const { tabId, scroll } = call;
    const reachedScrollLimit = (document?.scrolls ?? 0) >= 2;
    if (!tabId || !scroll || !reachedScrollLimit) return;

    const route = call.document?.route;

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

  private guardActiveEpisodes(
    call: RecoveryCall,
    context: string,
  ): ToolResult | undefined {
    for (const episode of this.loops.current) {
      const { warning } = episode;
      const reason = this.reads.guardEpisode(call, episode);
      if (reason) return this.block(call, warning, reason);

      if (this.shouldBlockRetry(call, episode, context)) {
        return this.block(call, warning, "unchanged-retry");
      }
    }
  }

  private shouldBlockRetry(
    call: RecoveryCall,
    episode: Episode,
    context: string,
  ): boolean {
    const { scope, tabId: affectedTab } = episode;
    const { tabId, snapshotId } = call;

    const matchesRetry =
      scope.kind === "retry" &&
      scope.callKey === call.key &&
      affectedTab === tabId;

    if (!matchesRetry) return false;

    const snapshotWasShown =
      !!tabId && !!snapshotId && this.included.get(tabId) === snapshotId;
    const contextUnchanged = scope.context === context;

    return !snapshotWasShown || contextUnchanged;
  }

  private record(
    call: RecoveryCall,
    signal: RecoverySignal,
    result: ToolResult,
    verificationRead: boolean,
  ): ToolResult {
    const { tabId, route } = signal;
    if (!tabId) {
      if (result.ok) this.loops.clear(`retry:${call.key}`);
      return result;
    }

    const document = this.documents.forDocument(tabId, route);
    const progress = this.documents.observe(document, call, signal);
    this.updateNavigationCycle(tabId, signal, progress);

    const advanced = this.recordTabProgress(tabId, call, progress);
    this.clearResolvedEpisodes(tabId, call, signal, result, progress, advanced);

    return this.reads.record(
      call,
      signal,
      document.history,
      result,
      verificationRead,
    );
  }

  private updateNavigationCycle(
    tabId: string,
    signal: RecoverySignal,
    progress: ObservedProgress,
  ): void {
    const { sourceProgress, changedControl } = progress;
    const hasNewFactsOrControls = sourceProgress || changedControl;
    const cycle = this.navigation.observe(tabId, signal, hasNewFactsOrControls);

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

    if (cycle === "escaped" || hasNewFactsOrControls)
      this.loops.clear(`cycle:${tabId}`);
  }

  private recordTabProgress(
    tabId: string,
    call: RecoveryCall,
    progress: ObservedProgress,
  ): boolean {
    const {
      navigated,
      sourceProgress,
      novelText,
      novelCandidate,
      changedControl,
      changedView,
    } = progress;

    const advanced =
      navigated ||
      sourceProgress ||
      novelText ||
      novelCandidate ||
      changedView ||
      changedControl;

    if (!advanced) return false;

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

    return true;
  }

  private clearResolvedEpisodes(
    tabId: string,
    call: RecoveryCall,
    signal: RecoverySignal,
    result: ToolResult,
    progress: ObservedProgress,
    advanced: boolean,
  ): void {
    for (const { key, tabId: affected, scope } of this.loops.current) {
      if (affected !== tabId) continue;
      if (!shouldClearEpisode(scope, call, signal, result, progress, advanced))
        continue;

      this.loops.clear(key);

      if (scope.kind === "scroll")
        this.documents.forDocument(tabId, scope.route).scrolls = 0;

      if (scope.kind === "retry") this.failures.delete(scope.callKey);
    }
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

function shouldClearEpisode(
  scope: Episode["scope"],
  call: RecoveryCall,
  signal: RecoverySignal,
  result: ToolResult,
  progress: ObservedProgress,
  advanced: boolean,
): boolean {
  const { navigated } = progress;

  switch (scope.kind) {
    case "open": {
      const hasLiveWholeSnapshot = !!signal.whole && signal.live;
      return navigated || hasLiveWholeSnapshot;
    }
    case "scroll":
      return advanced;
    case "retry": {
      const sameToolSucceededWithoutSnapshot =
        result.ok && call.name === scope.tool && !signal.whole;
      return navigated || sameToolSucceededWithoutSnapshot;
    }
    case "read": {
      if (navigated) return true;
      if (!sameRoute(scope.route, signal.route)) return false;

      const hasNewReadEvidence =
        progress.novelText ||
        progress.novelCandidate ||
        progress.changedControl ||
        progress.changedOverview;

      const acceptsSourceOrViewportProgress = scope.tool !== "findElements";

      const hasSourceOrViewportProgress =
        progress.sourceProgress || progress.changedView;

      return (
        hasNewReadEvidence ||
        (acceptsSourceOrViewportProgress && hasSourceOrViewportProgress)
      );
    }
    default:
      return false;
  }
}
