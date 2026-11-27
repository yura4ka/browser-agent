import { expect, test } from "bun:test";
import { Result } from "@/core/Result";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import { elementSearchKey } from "@/services/browser/BrowserObservations";
import type { ToolResult } from "@/tools/types";
import { TurnToolRecovery } from "./TurnToolRecovery";

function code(result: ToolResult) {
  return !result.ok && result.error instanceof ToolFailure
    ? result.error.kind
    : undefined;
}

function exhaust(recovery: TurnToolRecovery) {
  expect(recovery.finishIteration()).toBeUndefined();
  recovery.startIteration(new Map());
  expect(recovery.finishIteration()).toBeUndefined();
  expect(recovery.handoff.some(({ phase }) => phase === "exhausted")).toBe(
    true,
  );
  recovery.startIteration(new Map());
  return recovery.finishIteration()?.kind;
}

test.each([
  false,
  true,
])("recovers from a scroll batch only with changed evidence (changed: %s)", async (changed) => {
  const tabId = "tab-test";
  let revision = 0;
  const route = Bun.hash("https://example.test/brief");
  let wheels = 0;
  const recovery = new TurnToolRecovery(() => ({
    revision,
    document: { id: 1, route },
    snapshotId: revision ? `snapshot-${revision}` : undefined,
  }));
  const scroll = (y: number) =>
    recovery.execute(
      { toolName: "scroll", callId: "wheel", args: { tabId, y } },
      async () => {
        wheels++;
        return Result.Ok([]);
      },
    );
  const snapshot = (signature: bigint) =>
    recovery.execute(
      { toolName: "getAriaSnapshot", callId: "snapshot", args: { tabId } },
      async () => ({
        ...Result.Ok([]),
        evidence: {
          purpose: "snapshot",
          tabId,
          revision: ++revision,
          snapshotId: `snapshot-${revision}`,
          generation: "fresh",
          wholePage: true,
          documentUrl: "https://example.test/brief",
          signature,
        },
      }),
    );

  await snapshot(1n);
  expect((await scroll(5000)).ok).toBe(true);
  await snapshot(1n);
  expect((await scroll(2000)).ok).toBe(true);
  await snapshot(1n);
  const blocked = await scroll(1000);
  expect(code(blocked)).toBe("NO_PROGRESS");
  if (!blocked.ok) expect(blocked.error.hint).toContain("findElements");
  expect(code(await scroll(100))).toBe("NO_PROGRESS");
  expect(wheels).toBe(2);

  recovery.startIteration(new Map());
  expect(code(await scroll(100))).toBe("NO_PROGRESS");
  await snapshot(changed ? 2n : 1n);
  if (changed) expect(recovery.finishIteration()).toBeUndefined();
  else expect(exhaust(recovery)).toBe("NO_PROGRESS_LIMIT");
  expect(wheels).toBe(2);
  if (changed) {
    recovery.startIteration(new Map());
    expect((await scroll(100)).ok).toBe(true);
  }
});

test("changed viewport evidence permits continued scrolling for visual tasks", async () => {
  const tabId = "tab-test";
  const recovery = new TurnToolRecovery(() => ({ revision: 0 }));

  for (let position = 0; position < 5; position++) {
    await recovery.execute(
      { toolName: "screenshot", callId: "capture", args: { tabId } },
      async () => ({
        ...Result.Ok([]),
        evidence: {
          purpose: "screenshot",
          tabId,
          revision: 0,
          viewportSignature: BigInt(position),
        },
      }),
    );
    const result = await recovery.execute(
      { toolName: "scroll", callId: "wheel", args: { tabId, y: 300 } },
      async () => Result.Ok([]),
    );
    expect(result.ok).toBe(true);
  }
});

test("the scroll limit takes precedence over an unchanged retry", async () => {
  const tabId = "tab";
  const recovery = new TurnToolRecovery(() => ({ revision: 1 }));
  let dispatches = 0;
  const scroll = () =>
    recovery.execute(
      { toolName: "scroll", callId: "wheel", args: { tabId, y: 300 } },
      async () => {
        dispatches++;
        return {
          ok: false,
          error: new ToolFailure(
            "INVALID_ARGS",
            "bad scroll",
            "Correct the arguments.",
          ),
        };
      },
    );

  expect(code(await scroll())).toBe("INVALID_ARGS");
  expect(code(await scroll())).toBe("INVALID_ARGS");
  expect(recovery.handoff.map(({ warning }) => warning.kind)).toEqual([
    "INVALID_ARGS",
  ]);
  const blocked = await scroll();
  expect(code(blocked)).toBe("NO_PROGRESS");
  if (!blocked.ok) expect(blocked.error.message).toContain("repeated scroll");
  expect(dispatches).toBe(2);
});

test.each([
  false,
  true,
])("redirects duplicate tab opens to the original tab (resumed: %s)", async (resumed) => {
  const recovery = new TurnToolRecovery(() => ({
    revision: 1,
    snapshotId: "original",
  }));
  const url = "https://example.test/";
  let opens = 0;
  const open = (args: unknown) =>
    recovery.execute({ toolName: "newTab", callId: "open", args }, async () => {
      opens++;
      return {
        ...Result.Ok([]),
        evidence: {
          purpose: "navigation",
          tabId: "tab-original",
          revision: 1,
          destination: url,
        },
      };
    });

  expect((await open({ url })).ok).toBe(true);
  await recovery.execute(
    {
      toolName: "click",
      callId: "click",
      args: { tabId: "tab-original", ref: "e7", snapshotId: "s1" },
    },
    async () => ({
      ...Result.Ok([]),
      evidence: {
        purpose: "navigation",
        tabId: "tab-original",
        revision: 1,
        destination: `${url}packet`,
      },
    }),
  );

  const redirect = await open('{"url":"https://example.test"}');
  expect(code(redirect)).toBe("NO_PROGRESS");
  if (!redirect.ok)
    expect(redirect.error.hint).toContain(
      'getAriaSnapshot({"tabId":"tab-original"})',
    );
  expect(code(await open({ url }))).toBe("NO_PROGRESS");
  recovery.startIteration(new Map());
  expect(code(await open({ url }))).toBe("NO_PROGRESS");
  if (resumed) {
    await recovery.execute(
      {
        toolName: "getAriaSnapshot",
        callId: "resume",
        args: { tabId: "tab-original" },
      },
      async () => ({
        ...Result.Ok([]),
        evidence: {
          purpose: "snapshot",
          generation: "fresh",
          wholePage: true,
          documentUrl: `${url}packet`,
          tabId: "tab-original",
          snapshotId: "original",
          revision: 1,
        },
      }),
    );
  }
  if (resumed) expect(recovery.finishIteration()).toBeUndefined();
  else expect(exhaust(recovery)).toBe("NO_PROGRESS_LIMIT");
  expect(opens).toBe(1);
});

test("allows other URLs, intentional copies, and replacement of unavailable tabs", async () => {
  const live = new Set<string>();
  const recovery = new TurnToolRecovery((tabId) =>
    live.has(tabId) ? { revision: 1 } : undefined,
  );
  const url = "https://example.test/";
  let opens = 0;
  const open = (destination: string, separateCopy?: boolean) =>
    recovery.execute(
      {
        toolName: "newTab",
        callId: "open",
        args: { url: destination, separateCopy },
      },
      async () => {
        const tabId = `tab-${++opens}`;
        live.add(tabId);
        return {
          ...Result.Ok([]),
          evidence: { purpose: "navigation", tabId, revision: 1, destination },
        };
      },
    );

  expect((await open(url)).ok).toBe(true);
  expect((await open(`${url}reference`)).ok).toBe(true);
  expect((await open(url, true)).ok).toBe(true);
  live.delete("tab-3");
  const redirect = await open(url);
  expect(code(redirect)).toBe("NO_PROGRESS");
  if (!redirect.ok) expect(redirect.error.hint).toContain("tab-1");

  live.delete("tab-1");
  expect((await open(url)).ok).toBe(true);
  expect(opens).toBe(4);
});

test("permits one identical retry on unchanged evidence and treats JSON key order as equivalent", async () => {
  const revision = 1;
  let attempts = 0;
  const recovery = new TurnToolRecovery(() => ({ revision }));
  const execute = (args: unknown) =>
    recovery.execute(
      { toolName: "findElements", callId: "test", args },
      async () => {
        attempts++;
        return toolFailure("NO_MATCH", "test", "Narrow the query.");
      },
    );
  const args = { tabId: "tab", text: "entry" };
  expect(code(await execute(args))).toBe("NO_MATCH");
  expect(code(await execute('{"text":"entry", "tabId":"tab"}'))).toBe(
    "NO_MATCH",
  );
  expect(code(await execute(args))).toBe("NO_PROGRESS");
  recovery.startIteration(new Map());
  expect(code(await execute(args))).toBe("NO_PROGRESS");
  expect(exhaust(recovery)).toBe("RETRY_LIMIT");
  expect(attempts).toBe(2);
});

test("an unchanged failed call waits until fresh evidence is shown to the model", async () => {
  const tabId = "tab";
  let revision = 1;
  let snapshotId = "old";
  let attempts = 0;
  const route = Bun.hash("https://example.test/");
  const recovery = new TurnToolRecovery(() => ({
    revision,
    snapshotId,
    document: { id: 1, route },
  }));
  const find = () =>
    recovery.execute(
      {
        toolName: "findElements",
        callId: "find",
        args: { tabId, text: "field" },
      },
      async () => {
        attempts++;
        return attempts <= 2
          ? toolFailure(
              "BROWSER_ERROR",
              "search failed",
              "Get a fresh snapshot.",
            )
          : Result.Ok([{ type: "text", content: "New result" }]);
      },
    );
  expect(code(await find())).toBe("BROWSER_ERROR");
  expect(code(await find())).toBe("BROWSER_ERROR");
  expect(code(await find())).toBe("NO_PROGRESS");
  recovery.startIteration(new Map());
  await recovery.execute(
    { toolName: "getAriaSnapshot", callId: "refresh", args: { tabId } },
    async () => {
      snapshotId = "new";
      return {
        ...Result.Ok([]),
        evidence: {
          purpose: "snapshot",
          generation: "fresh",
          wholePage: true,
          documentUrl: "https://example.test/",
          signature: 27n,
          tabId,
          snapshotId,
          revision: ++revision,
        },
      };
    },
  );
  expect(code(await find())).toBe("NO_PROGRESS");
  expect(recovery.finishIteration()).toBeUndefined();
  recovery.startIteration(new Map([[tabId, snapshotId]]));
  expect((await find()).ok).toBe(true);
  expect(recovery.finishIteration()).toBeUndefined();
  expect(attempts).toBe(3);
});

test("counts search misses by resolved observation and query, not raw snapshot arguments", async () => {
  const revision = 1;
  const snapshotId = "first";
  const tabId = "tab";
  const recovery = new TurnToolRecovery(() => ({ revision, snapshotId }));
  const miss = (queryKey: string, explicitSnapshot = false) =>
    recovery.execute(
      {
        toolName: "findElements",
        callId: "miss",
        args: {
          tabId,
          ...(explicitSnapshot ? { snapshotId } : {}),
          text: queryKey,
        },
      },
      async () => ({
        ...toolFailure("NO_MATCH", "observation", "Follow a link."),
        evidence: {
          purpose: "search-miss",
          tabId,
          snapshotId,
          revision,
          queryKey,
        },
      }),
    );

  expect(code(await miss("heron", true))).toBe("NO_MATCH");
  expect(code(await miss("heron"))).toBe("NO_PROGRESS");
  expect(recovery.handoff).toMatchObject([{ tabId }]);
  expect(code(await miss("heron|link"))).toBe("NO_MATCH");
  expect(code(await miss(" HERON|LINK "))).toBe("NO_PROGRESS");
  recovery.startIteration(new Map());
  expect(code(await miss("heron owner"))).toBe("NO_MATCH");
  expect(exhaust(recovery)).toBe("NO_PROGRESS_LIMIT");
});

test.each([
  true,
  false,
])("lets a distinct queued search run after a stall (new evidence: %s)", async (novel) => {
  const tabId = "tab";
  const revision = 1;
  const snapshotId = "snapshot";
  const recovery = new TurnToolRecovery(() => ({ revision, snapshotId }));
  const executed: string[] = [];
  const search = (text: string, signature: bigint, explicitSnapshot = false) =>
    recovery.execute(
      {
        toolName: "findElements",
        callId: text,
        args: { tabId, text, ...(explicitSnapshot ? { snapshotId } : {}) },
      },
      async () => {
        executed.push(text);
        return {
          ...Result.Ok([{ type: "text", content: `evidence ${signature}` }]),
          evidence: {
            purpose: "search",
            generation: "cached",
            tabId,
            snapshotId,
            revision,
            wholePage: true,
            documentUrl: "https://example.test/",
            signature,
            queryKey: elementSearchKey({ tabId, text }),
          },
        };
      },
    );

  recovery.startIteration(new Map());
  expect((await search("timeline", 1n)).ok).toBe(true);
  recovery.startIteration(new Map());
  expect(await search("Timestamp", 1n)).toMatchObject({
    ok: true,
    value: [
      { content: "evidence 1" },
      { content: expect.stringContaining("different query returned the same") },
    ],
  });
  expect(recovery.handoff).toHaveLength(0);
  expect((await search("timeline", 1n)).ok).toBe(true);
  expect(code(await search(" TIMELINE ", 1n))).toBe("NO_PROGRESS");
  expect((await search("Severity", novel ? 2n : 1n)).ok).toBe(true);
  expect(code(await search(" SEVERITY ", 2n, true))).toBe("NO_PROGRESS");
  expect(executed).toEqual(["timeline", "Timestamp", "timeline", "Severity"]);
  expect(recovery.finishIteration()).toBeUndefined();
  expect(recovery.handoff).toHaveLength(novel ? 0 : 1);

  recovery.startIteration(new Map([[tabId, snapshotId]]));
  if (!novel) {
    expect((await search("time", 1n)).ok).toBe(true);
    expect(code(await search(" TIME ", 1n))).toBe("NO_PROGRESS");
    expect(exhaust(recovery)).toBe("NO_PROGRESS_LIMIT");
  }
});

test("caps queued search alternatives until the next iteration", async () => {
  const tabId = "tab";
  const snapshotId = "snapshot";
  const revision = 1;
  const recovery = new TurnToolRecovery(() => ({ revision, snapshotId }));
  const executed: string[] = [];
  const search = (text: string) =>
    recovery.execute(
      { toolName: "findElements", callId: text, args: { tabId, text } },
      async () => {
        executed.push(text);
        return {
          ...toolFailure("NO_MATCH", "observation", "Follow a link."),
          evidence: {
            purpose: "search-miss",
            tabId,
            snapshotId,
            revision,
            queryKey: elementSearchKey({ tabId, text }),
          },
        };
      },
    );

  expect(code(await search("timeline"))).toBe("NO_MATCH");
  expect(code(await search("timeline"))).toBe("NO_PROGRESS");

  const included = new Map([[tabId, snapshotId]]);
  recovery.startIteration(included);
  const alternatives = ["date", "time", "timestamp", "date range"];
  for (const query of alternatives) await search(query);
  expect(code(await search("calendar"))).toBe("NO_PROGRESS");
  expect(executed).toEqual(["timeline", "timeline", ...alternatives]);

  recovery.startIteration(included);
  await search("calendar");
  expect(executed.at(-1)).toBe("calendar");
});

test("an uncertain mutation needs a fresh observation and a new model iteration before another action", async () => {
  let snapshotId = "previous";
  let revision = 1;
  let attempts = 0;
  const recovery = new TurnToolRecovery(() => ({ revision, snapshotId }));
  const click = (tabId: string) =>
    recovery.execute(
      {
        toolName: "click",
        callId: "test",
        args: { tabId, snapshotId, ref: "e1" },
      },
      async () => {
        attempts++;
        return toolFailure(
          "ACTION_UNCERTAIN",
          "click",
          "Verify before retrying.",
        );
      },
    );
  const observe = (change: boolean) =>
    recovery.execute(
      { toolName: "getAriaSnapshot", callId: "test", args: { tabId: "tab" } },
      async () => {
        if (change) {
          revision++;
          snapshotId = "refreshed";
        }
        return {
          ...Result.Ok([]),
          evidence: {
            tabId: "tab",
            snapshotId,
            revision,
            purpose: "snapshot",
            generation: change ? "fresh" : "cached",
            wholePage: true,
            documentUrl: "https://example.test/",
          },
        };
      },
    );

  expect(code(await click("tab"))).toBe("ACTION_UNCERTAIN");
  expect(code(await click("tab"))).toBe("VERIFY_REQUIRED");
  expect(code(await click("other"))).toBe("ACTION_UNCERTAIN");
  await observe(false);
  recovery.startIteration(new Map([["tab", snapshotId]]));
  expect(code(await click("tab"))).toBe("VERIFY_REQUIRED");
  await observe(true);
  expect(code(await click("tab"))).toBe("VERIFY_REQUIRED");
  recovery.startIteration(new Map());
  expect(code(await click("tab"))).toBe("VERIFY_REQUIRED");
  snapshotId = "invalidated";
  recovery.startIteration(new Map([["tab", "refreshed"]]));
  expect(code(await click("tab"))).toBe("VERIFY_REQUIRED");
  await observe(true);
  recovery.startIteration(new Map([["tab", snapshotId]]));
  expect(code(await click("tab"))).toBe("ACTION_UNCERTAIN");
  expect(attempts).toBe(3);
});

test("verification blocks queued repeats and stops if the model does not refresh", async () => {
  const recovery = new TurnToolRecovery(() => ({ revision: 1 }));
  let attempts = 0;
  const click = () =>
    recovery.execute(
      { toolName: "click", callId: "click", args: { tabId: "tab" } },
      async () => {
        attempts++;
        return toolFailure(
          "ACTION_UNCERTAIN",
          "click",
          "Verify before retrying.",
        );
      },
    );
  expect(code(await click())).toBe("ACTION_UNCERTAIN");
  expect(code(await click())).toBe("VERIFY_REQUIRED");
  expect(code(await click())).toBe("VERIFY_REQUIRED");
  expect(recovery.finishIteration()).toBeUndefined();
  recovery.startIteration(new Map());
  expect(code(await click())).toBe("VERIFY_REQUIRED");
  expect(exhaust(recovery)).toBe("RETRY_LIMIT");
  expect(attempts).toBe(1);
});

test("a failed observation cannot bypass the retry limit by invalidating its own generation", async () => {
  let revision = 0;
  const recovery = new TurnToolRecovery(() => ({ revision }));
  const execute = () =>
    recovery.execute(
      { toolName: "getAriaSnapshot", callId: "test", args: { tabId: "tab" } },
      async () => {
        revision++;
        return toolFailure("BROWSER_ERROR", "observation", "Check the tab.");
      },
    );
  expect(code(await execute())).toBe("BROWSER_ERROR");
  expect(code(await execute())).toBe("BROWSER_ERROR");
  expect(code(await execute())).toBe("NO_PROGRESS");
  recovery.startIteration(new Map());
  expect(code(await execute())).toBe("NO_PROGRESS");
  expect(exhaust(recovery)).toBe("RETRY_LIMIT");
  expect(revision).toBe(2);
});

function readElement(
  recovery: TurnToolRecovery,
  args: { tabId: string; snapshotId: string; ref: string },
  content = "Active packet",
) {
  return recovery.execute(
    { toolName: "getTextContent", callId: "read", args },
    async () => Result.Ok([{ type: "text", content }]),
  );
}

test("a viewport change alone keeps a search stall, but a novel section read clears it", async () => {
  const tabId = "tab";
  const snapshotId = "current";
  const revision = 1;
  const documentUrl = "https://example.test/timeline";
  const document = { id: 1, route: Bun.hash(documentUrl) };
  const recovery = new TurnToolRecovery(() => ({
    revision,
    snapshotId,
    document,
  }));
  const screenshot = (viewportSignature: bigint) =>
    recovery.execute(
      { toolName: "screenshot", callId: "capture", args: { tabId } },
      async () => ({
        ...Result.Ok([]),
        evidence: {
          purpose: "screenshot",
          tabId,
          revision,
          viewportSignature,
        },
      }),
    );
  const search = () =>
    recovery.execute(
      {
        toolName: "findElements",
        callId: "search",
        args: { tabId, text: "checkpoint" },
      },
      async () => ({
        ...Result.Ok([{ type: "text", content: "Final checkpoint (e1)" }]),
        evidence: {
          purpose: "search",
          tabId,
          revision,
          snapshotId,
          generation: "cached",
          wholePage: true,
          documentUrl,
          signature: 1n,
          queryKey: elementSearchKey({ tabId, text: "checkpoint" }),
        },
      }),
    );
  await screenshot(1n);
  await search();
  await search();
  expect(recovery.handoff).toHaveLength(1);
  recovery.startIteration(new Map([[tabId, snapshotId]]));
  expect((await screenshot(2n)).ok).toBe(true);
  expect(recovery.handoff).toHaveLength(1);

  const content = "Mitigation started at 14:05.";
  const result = await recovery.execute(
    {
      toolName: "getTextContent",
      callId: "section",
      args: { tabId, snapshotId, ref: "e1", mode: "section" },
    },
    async () => ({
      ...Result.Ok([{ type: "text", content }]),
      evidence: {
        purpose: "document-text",
        tabId,
        revision,
        snapshotId,
        source: {
          kind: "section",
          documentId: 1,
          facts: [{ kind: "excerpt", text: content }],
          truncated: false,
        },
      },
    }),
  );
  expect(result.ok).toBe(true);
  expect(recovery.finishIteration()).toBeUndefined();
  expect(recovery.handoff).toHaveLength(0);
});

test("warns on repeated successful reads across snapshot generations before stopping", async () => {
  let revision = 1;
  let snapshotId = "first";
  const recovery = new TurnToolRecovery(() => ({ revision, snapshotId }));
  const read = () =>
    readElement(recovery, { tabId: "tab", snapshotId, ref: "e1" });

  recovery.startIteration(new Map());
  expect((await read()).ok).toBe(true);
  expect((await read()).ok).toBe(true);
  expect(code(await read())).toBe("NO_PROGRESS");
  expect(code(await read())).toBe("NO_PROGRESS");
  expect(code(await read())).toBe("NO_PROGRESS");

  snapshotId = "refreshed";
  revision++;
  recovery.startIteration(new Map([["tab", snapshotId]]));
  expect(code(await read())).toBe("NO_PROGRESS");
  expect(exhaust(recovery)).toBe("NO_PROGRESS_LIMIT");
});

test("different targets and new output are allowed, and a changed control resets the affected tab", async () => {
  const recovery = new TurnToolRecovery(() => ({ revision: 1 }));
  const args = { tabId: "tab", snapshotId: "snapshot", ref: "e1" };

  await readElement(recovery, args);
  await readElement(recovery, args);
  expect((await readElement(recovery, { ...args, ref: "e2" })).ok).toBe(true);
  expect((await readElement(recovery, { ...args, tabId: "other" })).ok).toBe(
    true,
  );
  expect((await readElement(recovery, args, "Updated packet")).ok).toBe(true);
  expect((await readElement(recovery, args, "Updated packet")).ok).toBe(true);
  expect(code(await readElement(recovery, args, "Updated packet"))).toBe(
    "NO_PROGRESS",
  );

  recovery.startIteration(new Map());
  await recovery.execute(
    {
      toolName: "setChecked",
      callId: "checked",
      args: { ...args, checked: true },
    },
    async () => Result.Ok([{ type: "text", content: "Checked: true" }]),
  );
  expect(recovery.finishIteration()).toBeUndefined();
  recovery.startIteration(new Map());
  expect((await readElement(recovery, args, "Updated packet")).ok).toBe(true);
});

test.each([
  ["findElements", "search"],
  ["getAriaSnapshot", "snapshot"],
] as const)("%s warns and stops on unchanged page evidence across generations", async (toolName, purpose) => {
  const tabId = "tab";
  let revision = 0;
  const document = { id: 1, route: Bun.hash("https://example.test/") };
  let snapshotId = "snapshot-0";
  const recovery = new TurnToolRecovery(() => ({
    revision,
    snapshotId,
    document,
  }));
  const read = async () => {
    return recovery.execute(
      {
        toolName,
        callId: "read",
        args:
          toolName === "findElements" ? { tabId, text: "Heron" } : { tabId },
      },
      async () => {
        snapshotId = `snapshot-${++revision}`;
        return {
          ...Result.Ok([{ type: "text", content: snapshotId }] as const),
          evidence: {
            ...(purpose === "search"
              ? { purpose, queryKey: "fixture" }
              : { purpose }),
            tabId,
            revision,
            snapshotId,
            generation: revision % 2 ? "fresh" : "cached",
            wholePage: true,
            documentUrl: "https://example.test/",
            signature: 1n,
          },
        };
      },
    );
  };

  expect((await read()).ok).toBe(true);
  expect(await read()).toMatchObject({
    ok: true,
    value: [
      { content: "snapshot-2" },
      { content: expect.stringContaining("NO_PROGRESS:") },
    ],
    evidence: { snapshotId: "snapshot-2" },
  });
  expect(code(await read())).toBe("NO_PROGRESS");
  expect(revision).toBe(2);
  recovery.startIteration(new Map([[tabId, "snapshot-2"]]));
  expect(code(await read())).toBe("NO_PROGRESS");
  expect(exhaust(recovery)).toBe("NO_PROGRESS_LIMIT");
});

test("a longer navigation cycle requires confirmed transitions, not click acknowledgments", async () => {
  const tabId = "tab";
  let document = { id: 0, route: 1n };
  const recovery = new TurnToolRecovery(() => ({
    revision: document.id,
    document,
  }));
  const click = (route?: bigint) =>
    recovery.execute(
      { toolName: "click", callId: "click", args: { tabId } },
      async () => {
        if (route === undefined) return Result.Ok([]);
        const from = document;
        document = { id: from.id + 1, route };
        return {
          ...Result.Ok([]),
          evidence: {
            purpose: "navigation",
            destination: "not used by recovery",
            tabId,
            revision: document.id,
            transition: { from, to: document, label: "Next branch" },
          },
        };
      },
    );
  for (const route of [2n, 3n, 1n, 2n, 3n]) await click(route);
  await click();
  expect(recovery.handoff).toHaveLength(0);
  await click(1n);
  expect(recovery.handoff).toMatchObject([{ key: "cycle:tab" }]);
  await click();
  expect(recovery.handoff).toHaveLength(1);
  await click(4n);
  expect(recovery.handoff).toHaveLength(0);
});

test("a navigation retry waits for changed evidence delivered to the model", async () => {
  const tabId = "tab";
  const document = { id: 1, route: 10n };
  let revision = 0;
  let snapshotId = "start";
  let attempts = 0;
  const recovery = new TurnToolRecovery(() => ({
    revision,
    snapshotId,
    document,
  }));
  const navigate = () =>
    recovery.execute(
      {
        toolName: "navigate",
        callId: "navigate",
        args: { tabId, url: "https://example.test/next" },
      },
      async () => {
        if (++attempts < 3)
          return toolFailure("BROWSER_ERROR", "navigation", "Check the page.");
        return {
          ...Result.Ok([]),
          evidence: {
            purpose: "navigation",
            tabId,
            revision,
            destination: "unused",
            transition: { from: document, to: { id: 2, route: 20n } },
          },
        };
      },
    );
  const observe = (signature: bigint) =>
    recovery.execute(
      { toolName: "getAriaSnapshot", callId: "observe", args: { tabId } },
      async () => {
        snapshotId = `snapshot-${++revision}`;
        return {
          ...Result.Ok([]),
          evidence: {
            purpose: "snapshot",
            tabId,
            snapshotId,
            revision,
            document,
            generation: "fresh",
            wholePage: true,
            documentUrl: "https://example.test/",
            signature,
          },
        };
      },
    );
  await observe(1n);
  await navigate();
  await navigate();
  expect(code(await navigate())).toBe("NO_PROGRESS");
  // Snapshot IDs alone don't change retry eligibility.
  await observe(1n);
  recovery.startIteration(new Map([[tabId, snapshotId]]));
  expect(code(await navigate())).toBe("NO_PROGRESS");
  // The prior snapshot stall allows one explicit probe after its evidence is invalidated.
  snapshotId = "";
  await observe(2n);
  expect(code(await navigate())).toBe("NO_PROGRESS");
  recovery.startIteration(new Map([[tabId, snapshotId]]));
  expect((await navigate()).ok).toBe(true);
  expect(recovery.handoff).toHaveLength(0);
  expect(attempts).toBe(3);
});

test("ready verification on one resumed tab does not release another tab or block its safe reads", async () => {
  const states = new Map(
    ["a", "b"].map((tab) => [tab, { revision: 1, snapshotId: "old" }]),
  );
  const recovery = new TurnToolRecovery((tab) => states.get(tab), ["a", "b"]);
  const click = (tabId: string) =>
    recovery.execute(
      { toolName: "click", callId: "click", args: { tabId } },
      async () => Result.Ok([]),
    );
  const refresh = (tabId: string, snapshotId: string) =>
    recovery.execute(
      { toolName: "getAriaSnapshot", callId: "refresh", args: { tabId } },
      async () => {
        const state = { revision: 2, snapshotId };
        states.set(tabId, state);
        return {
          ...Result.Ok([]),
          evidence: {
            purpose: "snapshot",
            generation: "fresh",
            wholePage: true,
            tabId,
            ...state,
            documentUrl: "https://example.test/",
            signature: 1n,
          },
        };
      },
    );
  expect(code(await click("a"))).toBe("VERIFY_REQUIRED");
  expect((await refresh("a", "a2")).ok).toBe(true);
  recovery.startIteration(new Map([["a", "a2"]]));
  expect(code(await click("a"))).toBe("VERIFY_REQUIRED");
  expect((await refresh("b", "b2")).ok).toBe(true);
  expect(code(await click("b"))).toBe("VERIFY_REQUIRED");
  recovery.startIteration(new Map());
  expect(code(await click("b"))).toBe("VERIFY_REQUIRED");
  recovery.startIteration(new Map([["b", "b2"]]));
  // An earlier call from this batch invalidated the observation before the click.
  states.set("b", { revision: 3, snapshotId: "invalidated" });
  expect(code(await click("b"))).toBe("VERIFY_REQUIRED");
  expect((await refresh("b", "b3")).ok).toBe(true);
  recovery.startIteration(new Map([["b", "b3"]]));
  expect((await click("b")).ok).toBe(true);
});
