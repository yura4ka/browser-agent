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

test.each([
  false,
  true,
])("recovers from a scroll batch only with changed evidence (changed: %s)", async (changed) => {
  const tabId = "tab-test";
  let revision = 0;
  let wheels = 0;
  const recovery = new TurnToolRecovery(() => ({ revision }));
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
  expect(recovery.finishIteration()?.kind).toBe(
    changed ? undefined : "NO_PROGRESS_LIMIT",
  );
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
  expect(recovery.finishIteration()?.kind).toBe(
    resumed ? undefined : "NO_PROGRESS_LIMIT",
  );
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
  expect(recovery.finishIteration()?.kind).toBe("RETRY_LIMIT");
  expect(attempts).toBe(2);
});

test("an unchanged failed call waits until fresh evidence is shown to the model", async () => {
  const tabId = "tab";
  let revision = 1;
  let snapshotId = "old";
  let attempts = 0;
  const recovery = new TurnToolRecovery(() => ({ revision, snapshotId }));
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
  expect(recovery.finishIteration()?.kind).toBe("NO_PROGRESS_LIMIT");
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
      { content: expect.stringContaining("NO_PROGRESS") },
    ],
  });
  expect(code(await search(" TIMELINE ", 1n))).toBe("NO_PROGRESS");
  expect((await search("Severity", novel ? 2n : 1n)).ok).toBe(true);
  expect(code(await search(" SEVERITY ", 2n, true))).toBe("NO_PROGRESS");
  expect(executed).toEqual(["timeline", "Timestamp", "Severity"]);
  expect(recovery.finishIteration()).toBeUndefined();
  expect(recovery.handoff).toHaveLength(novel ? 0 : 1);

  recovery.startIteration(new Map([[tabId, snapshotId]]));
  if (!novel) {
    expect((await search("started", 1n)).ok).toBe(true);
    expect(code(await search("corrective action", 3n))).toBe("NO_PROGRESS");
    expect(recovery.finishIteration()?.kind).toBe("NO_PROGRESS_LIMIT");
  }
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
  expect(recovery.finishIteration()?.kind).toBe("RETRY_LIMIT");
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
  expect(recovery.finishIteration()?.kind).toBe("RETRY_LIMIT");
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
  expect(recovery.finishIteration()?.kind).toBe("NO_PROGRESS_LIMIT");
});

test("different targets and new output are allowed, and mutations reset the affected tab", async () => {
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
    { toolName: "click", callId: "click", args },
    async () => Result.Ok([]),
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
  const recovery = new TurnToolRecovery(() => ({ revision }));
  const read = async (args: object = {}, signature = 1n) => {
    const snapshotId = `snapshot-${++revision}`;
    return recovery.execute(
      { toolName, callId: "read", args: { tabId, ...args } },
      async () => ({
        ...Result.Ok([{ type: "text", content: snapshotId }] as const),
        evidence: {
          ...(purpose === "search"
            ? { purpose, queryKey: "fixture" }
            : { purpose }),
          tabId,
          revision,
          snapshotId,
          generation: revision % 2 ? "fresh" : "cached",
          wholePage: !("scopeRef" in args),
          documentUrl: "https://example.test/",
          signature,
        },
      }),
    );
  };

  expect((await read({ text: "Project Heron" })).ok).toBe(true);
  expect(
    await read({ text: "Heron", snapshotId: "snapshot-1", scopeRef: "e2" }),
  ).toMatchObject({
    ok: true,
    value: [
      { content: "snapshot-2" },
      { content: expect.stringContaining("NO_PROGRESS:") },
    ],
    evidence: { snapshotId: "snapshot-2" },
  });
  const repeat = { text: "Heron", snapshotId: "snapshot-2", scopeRef: "e2" };
  expect(code(await read(repeat))).toBe("NO_PROGRESS");
  expect(revision).toBe(3);
  recovery.startIteration(new Map([[tabId, "snapshot-2"]]));
  expect(code(await read(repeat))).toBe("NO_PROGRESS");
  expect(recovery.finishIteration()?.kind).toBe("NO_PROGRESS_LIMIT");
});
