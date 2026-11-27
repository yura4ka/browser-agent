import type { RecoveryCall } from "./recoveryCalls";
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
    const { transition, live, kind, output } = signal;
    const navigated =
      !!transition && transition.from.route !== transition.to.route;
    const { sourceProgress, novelText } = recordEvidence(document, signal);
    const changedControl = recordControl(document, call, signal);
    const { changedOverview, changedView } = recordView(document, signal);

    if (changedControl || changedOverview) document.history.reads.clear();
    if (changedOverview) {
      document.history.misses.clear();
      document.history.candidates.clear();
    }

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

function recordEvidence(document: DocumentProgress, signal: RecoverySignal) {
  const { live, facts, text } = signal;
  const previousFactCount = document.facts.size;
  if (live) {
    for (const fact of facts) document.facts.add(fact);
  }
  const sourceProgress = document.facts.size > previousFactCount;

  const novelText = text !== undefined && !document.text.has(text);
  if (text !== undefined) document.text.add(text);

  return { sourceProgress, novelText };
}

function recordControl(
  document: DocumentProgress,
  call: RecoveryCall,
  signal: RecoverySignal,
): boolean {
  const { output, live, kind, readback } = signal;
  const isControlObservation = kind === "control-state" || readback;
  if (output === undefined || !live || !isControlObservation) return false;

  const key = `${call.name}:${call.target ?? call.key}`;
  const previous = document.controls.get(key);
  document.controls.set(key, output);
  return previous !== output && (previous !== undefined || readback);
}

function recordView(document: DocumentProgress, signal: RecoverySignal) {
  const { live, whole, viewport } = signal;
  const overview = live ? whole?.signature : undefined;
  const changedOverview =
    overview !== undefined &&
    document.overview !== undefined &&
    overview !== document.overview;
  const changedViewport =
    viewport !== undefined &&
    document.viewport !== undefined &&
    viewport !== document.viewport;

  if (overview !== undefined) document.overview = overview;
  if (viewport !== undefined) document.viewport = viewport;

  return { changedOverview, changedView: changedOverview || changedViewport };
}

export function sameRoute(a?: bigint, b?: bigint): boolean {
  // An absent route is useful only for non-browser callers and legacy mocks.
  return a === undefined || b === undefined || a === b;
}
