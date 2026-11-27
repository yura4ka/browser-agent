import { expect, test } from "bun:test";
import type { ToolCall } from "@/core/messages";
import type { BrowserEvidence } from "@/services/browser/evidence";
import { replayableCall } from "./contextGroups";

const target = { tabId: "tab-1", snapshotId: "snapshot-1", ref: "ref-1" };
const live: BrowserEvidence = {
  purpose: "control-state",
  tabId: target.tabId,
  snapshotId: target.snapshotId,
  revision: 1,
};
const tabs: BrowserEvidence = { purpose: "tabs", tabIds: [target.tabId] };

function call(toolName: string, args: unknown): ToolCall {
  return { callId: "call-1", toolName, args };
}

test("rejects malformed or non-object arguments before checking the tool", () => {
  for (const args of ["{", "null", "[]", "1", null, [], 1]) {
    expect(replayableCall(call("otherTool", args))).toBeUndefined();
    expect(replayableCall(call("getNavigationPolicy", args))).toBeUndefined();
  }

  const other = call("otherTool", '{"value":1}');
  expect(replayableCall(other)).toBeUndefined();
});

test("replays navigation policy and tab listing only with empty arguments", () => {
  expect(replayableCall(call("getNavigationPolicy", "{}"))).toEqual(
    call("getNavigationPolicy", "{}"),
  );
  expect(
    replayableCall(call("getNavigationPolicy", { unexpected: true })),
  ).toBeUndefined();
  expect(replayableCall(call("listTabs", {}), tabs)).toEqual(
    call("listTabs", {}),
  );
  expect(replayableCall(call("listTabs", {}))).toBeUndefined();
  expect(replayableCall(call("listTabs", {}), live)).toBeUndefined();
  expect(replayableCall(call("listTabs", target), tabs)).toBeUndefined();
});

test("tab-scoped replay requires matching evidence and accepts an omitted snapshot ID", () => {
  const read = call("inspectElement", target);
  expect(replayableCall(read, live)).toEqual(read);
  expect(replayableCall(read)).toBeUndefined();
  expect(replayableCall(read, tabs)).toBeUndefined();
  expect(replayableCall(read, { ...live, tabId: "other-tab" })).toBeUndefined();
  expect(
    replayableCall(read, { ...live, snapshotId: "old-snapshot" }),
  ).toBeUndefined();

  for (const toolName of ["getAriaSnapshot", "screenshot"]) {
    const observation = call(toolName, { tabId: target.tabId });
    expect(replayableCall(observation, live)).toEqual(observation);
  }
});

test("rejects ambiguous JSON and preserves original valid arguments", () => {
  const read = call(
    "getTextContent",
    '{"tabId":"shadowed","tabId":"tab-1","snapshotId":"snapshot-1","ref":"ref-1"}',
  );
  expect(replayableCall(read, live)).toBeUndefined();
  const original = call("getTextContent", ` ${JSON.stringify(target)} `);
  expect(replayableCall(original, live)).toBe(original);
  expect(
    replayableCall(
      call("getTextContent", { ...target, mode: "section" }),
      live,
    ),
  ).toEqual(call("getTextContent", { ...target, mode: "section" }));
});

test("replays searches with their literal text intact", () => {
  const search = { tabId: target.tabId, role: "button" };
  expect(replayableCall(call("findElements", search), live)).toEqual(
    call("findElements", search),
  );
  expect(
    replayableCall(call("findElements", { ...search, text: "Submit" }), live),
  ).toEqual(call("findElements", { ...search, text: "Submit" }));
  expect(replayableCall(call("click", target), live)).toBeUndefined();
  expect(replayableCall(call("newTab", {}), live)).toBeUndefined();
});
