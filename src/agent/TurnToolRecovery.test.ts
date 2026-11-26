import { expect, test } from "bun:test";
import { Result } from "@/core/Result";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import type { ToolResult } from "@/tools/types";
import { TurnToolRecovery } from "./TurnToolRecovery";

function code(result: ToolResult) {
  return !result.ok && result.error instanceof ToolFailure
    ? result.error.kind
    : undefined;
}

test("permits one identical retry on unchanged evidence and treats JSON key order as equivalent", async () => {
  let revision = 1;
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
  expect(code(await execute(args))).toBe("RETRY_LIMIT");
  expect(attempts).toBe(2);

  revision++;
  expect(code(await execute(args))).toBe("NO_MATCH");
  expect(attempts).toBe(3);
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
  expect(code(await execute())).toBe("RETRY_LIMIT");
  expect(revision).toBe(2);
});
