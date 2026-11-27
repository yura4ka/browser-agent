import { expect, test } from "bun:test";
import type { ToolResultMessage } from "@/core/messages";
import type { SourceRead } from "@/services/browser/evidence";
import { TurnEvidence } from "./TurnEvidence";

const tabId = "tab-aaaaa";
const accessible = () => ({ revision: 999 });
const excerpt = (text: string) => ({ kind: "excerpt", text }) as const;

function ingest(
  store: TurnEvidence,
  source: SourceRead,
  revision: number,
  tab = tabId,
) {
  const message: ToolResultMessage = {
    role: "tool",
    toolCallId: `call-${revision}`,
    toolName: "getTextContent",
    success: true,
    content: [{ type: "text", text: "Not extracted from the tool transcript" }],
  };
  store.ingest(message, {
    purpose: "document-text",
    tabId: tab,
    snapshotId: `private-${revision}`,
    revision,
    source,
  });
}

test("repeated refreshes deduplicate unchanged facts; inaccessible tabs contribute nothing", () => {
  const store = new TurnEvidence();
  for (let revision = 1; revision <= 100; revision++) {
    ingest(
      store,
      {
        kind: "overview",
        documentId: 1,
        routeKey: 10n,
        heading: "Same document",
        facts: [{ kind: "definition", term: "Vendor", definition: "VEN-42" }],
        truncated: false,
      },
      revision,
    );
  }
  ingest(
    store,
    {
      kind: "overview",
      documentId: 2,
      routeKey: 10n,
      heading: "Same document after browser reload",
      facts: [{ kind: "definition", term: "Vendor", definition: "VEN-42" }],
      truncated: false,
    },
    101,
  );
  expect(store.project(accessible)).toHaveLength(1);
  ingest(
    store,
    {
      kind: "overview",
      documentId: 1,
      heading: "Same heading in another tab",
      facts: [excerpt("The other tab is still available")],
      truncated: false,
    },
    101,
    "tab-bbbbb",
  );
  expect(store.project(accessible)).toHaveLength(2);
  const remaining = store.project((tab) =>
    tab === tabId ? undefined : accessible(),
  );
  expect(remaining).toHaveLength(1);
  expect(JSON.stringify(remaining[0].message)).not.toContain("VEN-42");
});

test("a higher-ranked duplicate replaces the original only if it fits", () => {
  const store = new TurnEvidence();
  const source = {
    kind: "overview",
    documentId: 1,
    heading: "Short",
    facts: [
      { kind: "definition", term: "Vendor", definition: "x".repeat(1010) },
    ],
    truncated: false,
  } satisfies SourceRead;
  ingest(store, source, 1);

  // The longer heading puts the same indivisible definition over the byte cap.
  ingest(store, { ...source, kind: "section", heading: "H".repeat(96) }, 2);
  expect(
    store.project(accessible).map(({ result }) => result.toolCallId),
  ).toEqual(["call-1"]);

  ingest(store, { ...source, kind: "section" }, 3);
  expect(
    store.project(accessible).map(({ result }) => result.toolCallId),
  ).toEqual(["call-3"]);
});

test("exact UTF-8 caps leave room for multiple sources; focused and explicit reads displace broad reads", () => {
  const store = new TurnEvidence();
  for (let id = 1; id < 12; id++) {
    ingest(
      store,
      {
        kind: id === 1 ? "section" : id === 2 ? "focused" : "overview",
        documentId: id,
        heading: "界".repeat(120),
        facts: [excerpt(`${id}: ${'💡界"\\'.repeat(400)}`)],
        truncated: false,
      },
      id,
    );
  }
  const projection = store.project(accessible);
  const serialized = JSON.stringify(projection.map(({ message }) => message));
  expect(projection).toHaveLength(3);
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(4097);
  expect(serialized).toContain("1: 💡界");
  expect(serialized).toContain("2: 💡界");
  expect(serialized).toContain("11: 💡界");
  for (const { message } of projection) {
    expect(Buffer.byteLength(JSON.stringify(message)) + 1).toBeLessThanOrEqual(
      1350,
    );
    const part = message.content[0];
    if (part.type !== "text") throw Error("Historical evidence must be text");
    const payload = JSON.parse(part.text.split("\n")[1]);
    expect(payload.truncated).toBe(true);
    expect(payload.facts[0].text).not.toContain("\uFFFD");
    expect(payload.facts[0].text).toBe(payload.facts[0].text.toWellFormed());
  }
});

test("private URL parameters, obvious visible credentials, and interactive state are not stored", () => {
  const store = new TurnEvidence();
  ingest(
    store,
    {
      kind: "text",
      documentId: 1,
      heading: "https://example.test/path?private=heading",
      facts: [
        excerpt("Password: hunter-example"),
        excerpt("A private link: https://example.test/path?q=private"),
        excerpt("Purchase order mismatch"),
      ],
      truncated: false,
    },
    1,
  );
  store.ingest(
    {
      role: "tool",
      toolName: "inspectElement",
      toolCallId: "inspect",
      success: true,
      content: [{ type: "text", text: "live-value" }],
    },
    { purpose: "control-state", tabId, revision: 1, snapshotId: "private-id" },
  );
  const serialized = JSON.stringify(
    store.project(accessible).map(({ message }) => message),
  );
  expect(serialized).toContain("Purchase order mismatch");
  for (const removed of [
    "hunter-example",
    "private",
    "live-value",
    "example.test",
  ])
    expect(serialized).not.toContain(removed);
});
