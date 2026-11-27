import { expect, test } from "bun:test";
import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import { TurnCheckpoint } from "./TurnCheckpoint";

test("records only verified link destinations and does not retain refs or URLs", () => {
  const checkpoint = new TurnCheckpoint();
  const tabId = "tab-abcde";
  const destination = "https://example.test/digest?private=1";
  const click = (ref: string, revision: number) =>
    checkpoint.record(
      { toolName: "click", callId: "click", args: { tabId, ref } },
      {
        ...Result.Ok([]),
        evidence: {
          purpose: "navigation",
          tabId,
          revision,
          destination,
          link: { sourceHeading: "Workspace", label: "Ibis summary" },
        },
      },
    );
  const observe = (documentUrl: string, revision: number, wholePage = true) =>
    checkpoint.record(
      { toolName: "getAriaSnapshot", callId: "view", args: { tabId } },
      {
        ...Result.Ok([]),
        evidence: {
          purpose: "snapshot",
          tabId,
          revision,
          documentUrl,
          wholePage,
          snapshotId: `snapshot-${revision}`,
          generation: "fresh",
          heading: "Status Digest",
        },
      },
    );

  click("e15", 2);
  observe(destination, 3, false);
  observe("https://example.test/unrelated", 4);
  expect(checkpoint.snapshot()?.linkVisits).toBeUndefined();
  expect(checkpoint.snapshot()?.pending).toHaveLength(1);
  expect(checkpoint.snapshot()?.facts).toEqual([]);

  observe(destination, 5);
  expect(checkpoint.snapshot()?.linkVisits).toBeUndefined();
  expect(checkpoint.snapshot()?.pending).toEqual([]);
  expect(checkpoint.snapshot()?.facts).toEqual([
    {
      tabId,
      kind: "destination-observed",
      action: "click",
      observedBy: "getAriaSnapshot",
    },
  ]);

  click("f4e15", 6);
  observe("https://example.test/unrelated", 5);
  observe(destination, 6);
  expect(checkpoint.snapshot()?.pending).toHaveLength(1);
  expect(checkpoint.snapshot()?.linkVisits).toBeUndefined();

  observe(destination, 7);
  expect(checkpoint.snapshot()?.linkVisits).toHaveLength(1);
  click("f6e15", 8);
  observe(destination, 9);
  expect(checkpoint.snapshot()?.linkVisits).toEqual([
    {
      tabId,
      sourceHeading: "Workspace",
      label: "Ibis summary",
      destinationHeading: "Status Digest",
    },
  ]);
  expect(JSON.stringify(checkpoint.snapshot())).not.toContain(destination);
  expect(JSON.stringify(checkpoint.snapshot())).not.toContain("f4e15");
});

test("records scroll actions only when their outcome is uncertain", () => {
  const checkpoint = new TurnCheckpoint();
  const tabId = "tab-abcde";

  for (const action of ["scroll", "scrollIntoView"]) {
    const call = { toolName: action, callId: action, args: { tabId } };
    checkpoint.record(call, Result.Ok([]));
    checkpoint.record(call, toolFailure("ACTION_UNCERTAIN", action, "Observe"));
  }

  expect(checkpoint.snapshot()).toEqual({
    activeTab: tabId,
    facts: [],
    pending: [
      { tabId, action: "scroll", outcome: "uncertain" },
      { tabId, action: "scrollIntoView", outcome: "uncertain" },
    ],
  });
});
