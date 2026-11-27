import { expect, test } from "bun:test";
import { Result } from "@/core/Result";
import { ToolFailure } from "@/core/toolFailure";
import type { BrowserEvidence } from "@/services/browser/evidence";
import { classifyBrowserCall } from "./recoveryCalls";
import { recoverySignal } from "./recoverySignals";

const current = {
  snapshotId: "current",
  revision: 2,
  document: { id: 1, route: 1n },
};

const snapshot = {
  purpose: "snapshot",
  tabId: "evidence-tab",
  snapshotId: current.snapshotId,
  revision: current.revision,
  generation: "fresh",
  wholePage: true,
  documentUrl: "https://example.test/",
  signature: 0n,
} satisfies BrowserEvidence;

function callFor(toolName: string) {
  return classifyBrowserCall(
    { toolName, callId: "call", args: { tabId: "call-tab" } },
    () => current,
  );
}

test("prefers evidence identity, then the URL hash, then call identity", () => {
  const call = callFor("getAriaSnapshot");
  const result = Result.Ok([]);

  const withDocument = recoverySignal(call, {
    ...result,
    evidence: { ...snapshot, document: { id: 2, route: 0n } },
  });
  expect(withDocument.tabId).toBe(snapshot.tabId);
  expect(withDocument.route).toBe(0n);
  expect(recoverySignal(call, { ...result, evidence: snapshot }).route).toBe(
    Bun.hash(snapshot.documentUrl),
  );

  const withTabs = recoverySignal(call, {
    ...result,
    evidence: { purpose: "tabs", tabIds: [] },
  });
  expect(withTabs.tabId).toBe(call.tabId);
  expect(withTabs.route).toBe(current.document.route);
});

test("snapshot freshness requires both the snapshot ID and revision to match", () => {
  const call = callFor("getAriaSnapshot");
  const result = { ...Result.Ok([]), evidence: snapshot };

  expect(recoverySignal(call, result, current).live).toBe(true);
  expect(recoverySignal(call, result, { ...current, revision: 3 }).live).toBe(
    false,
  );
  expect(
    recoverySignal(call, result, { ...current, snapshotId: "other" }).live,
  ).toBe(false);
  expect(recoverySignal(call, result).live).toBe(false);
  expect(recoverySignal(call, Result.Ok([])).live).toBe(true);
});

test("observation signatures take precedence over successful output hashing", () => {
  const call = callFor("fillText");
  const failure = new ToolFailure("VERIFY_REQUIRED", "field", "Inspect it");
  const failed = Result.Err(failure);
  const result = Result.Ok([{ type: "text" as const, content: "filled" }]);

  const failedSignal = recoverySignal(call, { ...failed, evidence: snapshot });
  expect(failedSignal.failure).toBe(failure);
  expect(failedSignal.readback).toBe(false);
  expect(failedSignal.output).toBe(snapshot.signature);
  expect(failedSignal.whole).toBeUndefined();
  expect(recoverySignal(call, failed).output).toBeUndefined();

  const succeededSignal = recoverySignal(call, result);
  expect(succeededSignal.readback).toBe(true);
  expect(succeededSignal.output).toBe(Bun.hash(JSON.stringify(result.value)));
  expect(recoverySignal(call, { ...result, evidence: snapshot }).output).toBe(
    snapshot.signature,
  );
});

test("explicit read keys override query and snapshot fallbacks", () => {
  const call = { ...callFor("getAriaSnapshot"), readKey: undefined };
  const result = Result.Ok([]);
  const search = {
    ...snapshot,
    purpose: "search",
    queryKey: "query",
  } satisfies BrowserEvidence;
  const miss = { ...search, purpose: "search-miss" } satisfies BrowserEvidence;
  const queryKey = `query:${Bun.hash(search.queryKey)}`;

  expect(recoverySignal(call, { ...result, evidence: search }).readKey).toBe(
    queryKey,
  );
  expect(recoverySignal(call, { ...result, evidence: miss }).readKey).toBe(
    queryKey,
  );
  expect(recoverySignal(call, { ...result, evidence: snapshot }).readKey).toBe(
    "snapshot:whole",
  );
  expect(
    recoverySignal(call, {
      ...result,
      evidence: { ...snapshot, wholePage: false },
    }).readKey,
  ).toBe("snapshot:scope");
  expect(
    recoverySignal(
      { ...call, readKey: "explicit" },
      { ...result, evidence: search },
    ).readKey,
  ).toBe("explicit");
});
