import type { RecoveryCall } from "./browserCalls";
import type { RecoverySignal } from "./recoverySignals";

export type ReadHistory = {
  reads: Map<string, { output?: bigint; count: number }>;
  candidates: Map<bigint, Set<string>>;
  misses: Set<string>;
};

export type DocumentProgress = {
  history: ReadHistory;
  facts: Set<bigint>;
  text: Set<bigint>;
  controls: Map<string, bigint>;
  scrolls: number;
  viewport?: bigint;
  overview?: bigint;
};

export class DocumentRecoveryProgress {
  private readonly documents = new Map<string, DocumentProgress>();

  forDocument(tabId: string, route?: bigint): DocumentProgress {
    const key = `${tabId}:${route ?? ""}`;
    const existing = this.documents.get(key);
    if (existing) return existing;
    const document: DocumentProgress = {
      history: { reads: new Map(), candidates: new Map(), misses: new Set() },
      facts: new Set(),
      text: new Set(),
      controls: new Map(),
      scrolls: 0,
    };
    this.documents.set(key, document);
    return document;
  }

  observe(
    document: DocumentProgress,
    call: RecoveryCall,
    signal: RecoverySignal,
  ) {
    const { transition, live, kind, output, text, viewport } = signal;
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
    const novelText = text !== undefined && !document.text.has(text);
    if (text !== undefined) document.text.add(text);

    const controlKey = `${call.name}:${call.target ?? call.key}`;
    let changedControl = false;
    if (
      output !== undefined &&
      live &&
      (kind === "control-state" || signal.readback)
    ) {
      const oldControl = document.controls.get(controlKey);
      changedControl =
        oldControl !== output && (oldControl !== undefined || signal.readback);
      document.controls.set(controlKey, output);
    }
    const overview = live ? signal.whole?.signature : undefined;
    const changedOverview =
      overview !== undefined &&
      document.overview !== undefined &&
      overview !== document.overview;
    const changedView =
      changedOverview ||
      (viewport !== undefined &&
        document.viewport !== undefined &&
        viewport !== document.viewport);
    if (changedControl || changedOverview) document.history.reads.clear();
    if (changedOverview) {
      document.history.misses.clear();
      document.history.candidates.clear();
    }
    if (overview !== undefined) document.overview = overview;
    if (viewport !== undefined) document.viewport = viewport;
    if (changedView || changedControl || navigated) {
      document.scrolls = 0;
      if (call.tabId)
        this.forDocument(call.tabId, call.document?.route).scrolls = 0;
    }

    // Assess novelty before ReadRecovery records the current result.
    const novelCandidate =
      live &&
      kind === "search" &&
      output !== undefined &&
      !document.history.candidates.has(output);
    return {
      navigated,
      sourceProgress,
      novelText,
      novelCandidate,
      changedControl,
      changedOverview,
      changedView,
    };
  }
}

export function sameRoute(a?: bigint, b?: bigint): boolean {
  // An absent route is useful only for non-browser callers and legacy mocks.
  return a === undefined || b === undefined || a === b;
}
