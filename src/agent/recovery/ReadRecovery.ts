import { ToolFailure } from "@/core/toolFailure";
import type { ToolResult } from "@/tools/types";
import { type ReadHistory, sameRoute } from "./DocumentRecoveryProgress";
import type { RecoveryCall } from "./recoveryCalls";
import type { RecoverySignal } from "./recoverySignals";
import type { Episode, TurnLoopRecovery } from "./TurnLoopRecovery";

const readHint =
  "Try a different or broader query, or read a returned candidate (use section mode for a heading). Use the current whole-page snapshot to follow a known authorized link. If it is missing or stale, take a fresh getAriaSnapshot.";

export class ReadRecovery {
  private readonly queriesInBatch = new Set<string>();
  private readonly guardedSearchBatches = new Set<string>();
  private readonly refreshProbes = new Set<string>();

  constructor(private readonly loops: TurnLoopRecovery) {}

  startIteration(): void {
    this.queriesInBatch.clear();
    this.guardedSearchBatches.clear();
    this.refreshProbes.clear();
  }

  dispatched(call: RecoveryCall): void {
    if (call.query)
      this.queriesInBatch.add(
        `${call.tabId}:${call.document?.route}:${call.query}`,
      );
  }

  guardBatch(call: RecoveryCall): ToolFailure | undefined {
    const { tabId, query } = call;
    const searchScope = `${tabId}:${call.document?.route}`;
    if (
      query &&
      this.guardedSearchBatches.has(searchScope) &&
      this.queriesInBatch.has(`${searchScope}:${query}`)
    ) {
      return new ToolFailure(
        "NO_PROGRESS",
        "duplicate queued search",
        "Use the existing result or try a different query or candidate.",
      );
    }
  }

  guardEpisode(
    call: RecoveryCall,
    { tabId: affected, scope }: Episode,
  ): "read-repeat" | "search-batch-limit" | undefined {
    const { tabId, name, query, readKey } = call;
    const route = call.document?.route;
    if (
      tabId !== affected ||
      scope.kind !== "read" ||
      scope.tool !== name ||
      !sameRoute(scope.route, route)
    )
      return;

    const searchScope = `${tabId}:${route}`;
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
        return;
      }
      return "read-repeat";
    }
    if (query) {
      const dispatched = [...this.queriesInBatch].filter((key) =>
        key.startsWith(`${searchScope}:`),
      );
      // Give queued alternatives room without letting an arbitrarily large batch spend retries.
      if (dispatched.length >= 4) return "search-batch-limit";
    }
  }

  record(
    call: RecoveryCall,
    signal: RecoverySignal,
    history: ReadHistory,
    result: ToolResult,
    verificationRead: boolean,
  ): ToolResult {
    const { kind, output, tabId, route, readKey: key } = signal;
    if (
      !key ||
      verificationRead ||
      (output === undefined && kind !== "search-miss")
    )
      return result;

    let converged: Set<string> | undefined;
    if (kind === "search" && output !== undefined) {
      converged = history.candidates.get(output) ?? new Set();
      history.candidates.set(output, converged);
    }
    if (kind === "search-miss") converged = history.misses;
    const differentQuery = converged?.size && !converged.has(key);
    converged?.add(key);
    const previous = history.reads.get(key);
    const count =
      previous && previous.output === output ? previous.count + 1 : 1;
    history.reads.set(key, { output, count });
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
}

function addHint(
  result: Extract<ToolResult, { ok: true }>,
  content: string,
): ToolResult {
  return { ...result, value: [...result.value, { type: "text", content }] };
}
