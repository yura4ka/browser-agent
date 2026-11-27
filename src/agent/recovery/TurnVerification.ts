import { browserDebug } from "@/core/browserDebug";
import { ToolFailure } from "@/core/toolFailure";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import type { RecoveryCall } from "./recoveryCalls";

type Pending = {
  blockedAt?: string;
  refreshed?: VerificationSnapshot;
  accepted?: VerificationSnapshot;
  resumed?: boolean;
};

type VerificationSnapshot = { snapshotId: string; revision: number };

export const verificationWarning = new ToolFailure(
  "VERIFY_REQUIRED",
  "previous tab action",
  "Take a fresh unscoped getAriaSnapshot of the affected tab and verify the expected result before acting again. If it is unavailable, ask the user before retrying.",
);

export class TurnVerification {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly lookup: (tabId: string) => ObservationState | undefined,
    resumedTabs: Iterable<string>,
  ) {
    for (const tabId of resumedTabs) {
      this.pending.set(tabId, {
        resumed: true,
        blockedAt: lookup(tabId)?.snapshotId,
      });
    }
  }

  get snapshots(): ReadonlyMap<string, string | undefined> {
    return new Map(
      [...this.pending].flatMap(([tabId, state]) => {
        const current = this.lookup(tabId);
        if (matches(current, state.accepted)) return [];
        return [
          [
            tabId,
            matches(current, state.refreshed)
              ? state.refreshed?.snapshotId
              : undefined,
          ],
        ];
      }),
    );
  }

  start(delivered: ReadonlyMap<string, string>): string[] {
    const cleared = [];
    for (const [tabId, pending] of this.pending) {
      if (!pending.refreshed) continue;
      const current = matches(this.lookup(tabId), pending.refreshed);
      const included = delivered.get(tabId) === pending.refreshed.snapshotId;
      browserDebug("verification.delivery", { tabId, current, included });
      if (!current || !included) continue;
      pending.accepted = pending.refreshed;
      cleared.push(tabId);
    }
    return cleared;
  }

  blocked(call: RecoveryCall): string[] {
    if (!call.mutation && call.name !== "newTab") return [];
    return [...this.pending].flatMap(([tabId, pending]) => {
      const relevant =
        pending.resumed || (call.mutation && call.tabId === tabId);
      return relevant && !this.isAccepted(tabId, pending) ? [tabId] : [];
    });
  }

  requiresSnapshot(tabId: string | undefined): boolean {
    const pending = tabId && this.pending.get(tabId);
    return !!pending && !this.isAccepted(tabId, pending);
  }

  acceptedFor(call: RecoveryCall): string[] {
    if (!call.mutation && call.name !== "newTab") return [];
    return [...this.pending].flatMap(([tabId, pending]) =>
      (pending.resumed || call.tabId === tabId) &&
      this.isAccepted(tabId, pending)
        ? [tabId]
        : [],
    );
  }

  consume(tabIds: Iterable<string>): void {
    for (const tabId of tabIds) this.pending.delete(tabId);
  }

  uncertain(tabId: string): void {
    this.pending.set(tabId, {
      ...this.pending.get(tabId),
      blockedAt: this.lookup(tabId)?.snapshotId,
      refreshed: undefined,
      accepted: undefined,
    });
    browserDebug("verification.required", { tabId });
  }

  observe(call: RecoveryCall, evidence: BrowserEvidence | undefined): void {
    if (!call.wholeSnapshot || !evidence || !isRecoverySnapshot(evidence))
      return;
    const { tabId, snapshotId, revision } = evidence;
    const pending = this.pending.get(tabId);
    if (call.tabId !== tabId || !pending || snapshotId === pending.blockedAt)
      return;
    const snapshot = { snapshotId, revision };
    if (!matches(this.lookup(tabId), snapshot)) return;
    pending.refreshed = snapshot;
    browserDebug("verification.snapshot-ready", { tabId });
  }

  private isAccepted(tabId: string, pending: Pending): boolean {
    return matches(this.lookup(tabId), pending.accepted);
  }
}

function matches(
  state?: ObservationState,
  snapshot?: VerificationSnapshot,
): boolean {
  return (
    !!snapshot &&
    state?.snapshotId === snapshot.snapshotId &&
    state.revision === snapshot.revision
  );
}
