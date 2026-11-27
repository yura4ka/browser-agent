import { expect, test } from "bun:test";
import { Result } from "@/core/Result";
import type { BrowserEvidence } from "@/services/browser/evidence";
import { DocumentRecoveryProgress } from "./DocumentRecoveryProgress";
import { classifyBrowserCall } from "./recoveryCalls";
import { recoverySignal } from "./recoverySignals";

test("an overview change clears history so a previously seen candidate is novel again", () => {
  const progress = new DocumentRecoveryProgress();
  const tabId = "tab";
  const route = 1n;
  const document = progress.forDocument(tabId, route);
  const current = {
    revision: 1,
    snapshotId: "snapshot",
    document: { id: 1, route },
  };
  const observation = {
    tabId,
    revision: current.revision,
    snapshotId: current.snapshotId,
    generation: "fresh",
    wholePage: true,
    documentUrl: "https://example.test/",
  } as const;
  const observe = (toolName: string, evidence: BrowserEvidence) => {
    const call = classifyBrowserCall(
      { toolName, callId: toolName, args: { tabId } },
      () => current,
    );
    const signal = recoverySignal(
      call,
      { ...Result.Ok([]), evidence },
      current,
    );
    return progress.observe(document, call, signal);
  };
  const snapshot = (signature: bigint) =>
    observe("getAriaSnapshot", {
      ...observation,
      purpose: "snapshot",
      signature,
    });
  const search = () =>
    observe("findElements", {
      ...observation,
      purpose: "search",
      queryKey: "query",
      signature: 3n,
    });

  document.history.reads.set("read", { count: 1 });
  document.history.misses.add("miss");
  document.history.candidates.set(3n, new Set(["query"]));

  expect(snapshot(1n).changedOverview).toBe(false);
  expect(search().novelCandidate).toBe(false);
  expect(snapshot(2n).changedOverview).toBe(true);
  expect(document.history.reads.size).toBe(0);
  expect(document.history.misses.size).toBe(0);
  expect(search().novelCandidate).toBe(true);
  expect(document.history.candidates.size).toBe(0);
});

test("navigation resets scroll counts for the observed and originating routes", () => {
  const progress = new DocumentRecoveryProgress();
  const tabId = "tab";
  const from = { id: 1, route: 1n };
  const to = { id: 2, route: 2n };
  const origin = progress.forDocument(tabId, from.route);
  const destination = progress.forDocument(tabId, to.route);
  origin.scrolls = 2;
  destination.scrolls = 1;

  const call = classifyBrowserCall(
    { toolName: "click", callId: "click", args: { tabId } },
    () => ({ revision: 1, document: from }),
  );
  const signal = recoverySignal(call, {
    ...Result.Ok([]),
    evidence: {
      purpose: "navigation",
      tabId,
      revision: 2,
      destination: "https://example.test/next",
      transition: { from, to },
    },
  });

  expect(progress.observe(destination, call, signal).navigated).toBe(true);
  expect(origin.scrolls).toBe(0);
  expect(destination.scrolls).toBe(0);
});
