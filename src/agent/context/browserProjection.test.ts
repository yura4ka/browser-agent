import { expect, test } from "bun:test";
import { priority, projectBrowserBatches } from "./browserProjection";
import type { Batch } from "./contextGroups";
import { TurnEvidence } from "./TurnEvidence";

const tabId = "tab-aaaaa";
const state = { revision: 1, snapshotId: "live" };
const snapshot = {
  purpose: "snapshot",
  generation: "fresh",
  wholePage: true,
  tabId,
  ...state,
  documentUrl: "https://example.test/",
} as const;

function toolBatch(...tools: { name: string; args: object }[]): Batch {
  const toolCalls = tools.map(({ name, args }, i) => ({
    toolName: name,
    callId: `call-${i}`,
    args,
  }));
  return {
    message: { role: "assistant", content: [], toolCalls },
    results: toolCalls.map(({ toolName, callId }) => ({
      role: "tool",
      toolName,
      toolCallId: callId,
      success: true,
      content: [{ type: "text", text: toolName }],
    })),
  };
}

test("a replayable mixed batch projects only the required result in tight mode", () => {
  const batch = toolBatch(
    { name: "listTabs", args: {} },
    { name: "getAriaSnapshot", args: { tabId } },
  );
  const [tabs, required] = batch.results;
  const evidence = new TurnEvidence();
  evidence.ingest(tabs, { purpose: "tabs", tabIds: [tabId] });
  evidence.ingest(required, snapshot);

  const candidates = projectBrowserBatches([batch], {
    evidence,
    lookup: () => state,
    required: () => true,
    tight: true,
  });

  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({
    offset: 4,
    priority: priority.required,
    snapshots: [snapshot],
  });
  expect(candidates[0].native).toBeUndefined();
  expect(candidates[0].results?.[0]).toBe(required);
});

test("a trailing non-tool batch keeps historical pairs without latest-only data", () => {
  const tabs = toolBatch({ name: "listTabs", args: {} });
  const policy = toolBatch({ name: "getNavigationPolicy", args: {} });
  const evidence = new TurnEvidence();
  evidence.ingest(tabs.results[0], { purpose: "tabs", tabIds: [tabId] });
  const input = {
    evidence,
    lookup: () => state,
    required: () => false,
    tight: false,
  };

  const trailing: Batch = {
    message: { role: "assistant", content: [] },
    results: [],
  };
  expect(
    projectBrowserBatches([tabs], input).map(({ offset }) => offset),
  ).toEqual([0, 1]);
  expect(
    projectBrowserBatches([policy], input).map(({ offset }) => offset),
  ).toEqual([0]);
  for (const batch of [tabs, policy]) {
    const projected = projectBrowserBatches([batch, trailing], input);
    expect(projected).toHaveLength(1);
    expect(projected[0].messages[1]).toMatchObject({
      role: "tool",
      content: [
        {
          type: "text",
          text: expect.stringContaining("Historical result omitted"),
        },
      ],
    });
  }
});

test("native projections preserve original result identity for selection", () => {
  const earlier = toolBatch({ name: "getAriaSnapshot", args: { tabId } });
  const later = toolBatch({ name: "getAriaSnapshot", args: { tabId } });
  const original = later.results[0];
  const evidence = new TurnEvidence();
  evidence.ingest(earlier.results[0], snapshot);
  evidence.ingest(original, snapshot);

  const candidates = projectBrowserBatches([earlier, later], {
    evidence,
    lookup: () => state,
    required: () => false,
    tight: false,
  });

  const native = candidates.find(({ batch, native }) => batch === 1 && native);
  const live = candidates.find(
    ({ batch, offset }) => batch === 1 && offset === 1,
  );
  expect(native?.results?.[0]).toBe(original);
  expect(live?.results?.[0]).toBe(original);
  expect(native?.messages[0]).toMatchObject({
    toolCalls: [{ callId: "call-0" }],
  });
  expect(native?.messages[1]).toMatchObject({
    toolCallId: "call-0",
  });
  expect(original.toolCallId).toBe("call-0");
});
