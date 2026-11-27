import type { CanonicalMessage } from "@/core/messages";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
} from "@/services/browser/evidence";
import type { ContextInput } from "./ContextManager";
import { browserData } from "./projectedMessages";

export function prepareRecoveryContext(input: ContextInput) {
  const verificationTabs = [...(input.verification?.keys() ?? [])];
  const loopTabs = new Set<string>();
  const guidance: CanonicalMessage[] = [];

  for (const { tabId, warning } of input.loopRecovery ?? []) {
    if (tabId) loopTabs.add(tabId);
    guidance.push({
      role: "system",
      content: `Loop recovery${tabId ? ` on ${tabId}` : ""}: ${warning.message}. ${warning.hint} Blocked repeats are not executed. If you cannot make progress, report the blocker.`,
    });
  }

  if (verificationTabs.length) {
    guidance.push({
      role: "system",
      content: `An earlier action needs verification on: ${verificationTabs.join(", ")}. Use a fresh unscoped getAriaSnapshot on any affected tab without a current verification snapshot. Verify the outcome before repeating the action.`,
    });
  }

  const needsVerification = (tabId: string) =>
    input.verification?.has(tabId) || loopTabs.has(tabId);

  const requiredSnapshot = (item: BrowserEvidence) =>
    isRecoverySnapshot(item) &&
    (input.verification?.get(item.tabId) === item.snapshotId ||
      loopTabs.has(item.tabId));

  const pending = input.checkpoint?.pending.filter(({ tabId }) =>
    needsVerification(tabId),
  );

  const branches = input.loopRecovery?.flatMap((item) =>
    "branches" in item && item.branches ? [item.branches] : [],
  );

  const requiredStatus: CanonicalMessage[] = [];
  const destinations = new Set(
    input.checkpoint?.pending
      .filter(({ condition, tabId }) => condition && input.lookup(tabId))
      .map(({ tabId }) => tabId),
  );

  for (const tabId of destinations) {
    requiredStatus.push({
      role: "system",
      content: `A destination still needs observation. Take a fresh getAriaSnapshot(${JSON.stringify({ tabId })}) to verify it.`,
    });
  }

  if (pending?.length) {
    requiredStatus.push(
      browserData("Pending browser actions — verify before retrying", pending),
    );
  }

  if (branches?.length) {
    requiredStatus.push(
      browserData(
        "Navigation recovery — tried links and untried current link labels",
        branches,
      ),
    );
  }

  return { guidance, requiredStatus, needsVerification, requiredSnapshot };
}
