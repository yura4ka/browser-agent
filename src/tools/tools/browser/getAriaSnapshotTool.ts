import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { observationArgsSchema } from "./schemas";

export const getAriaSnapshotTool = createTool({
  name: "getAriaSnapshot",
  description:
    "Capture a compact overview of main-page navigation, controls, and headings with tabId alone, including after UI changes. Use findElements to look up omitted entries in the capture. Add both snapshotId and scopeRef for a narrower view that may reuse cached data. Cached views cannot verify changes. Iframe content is not supported.",
  argsSchema: observationArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.getAriaSnapshot(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    if (Result.isErr(result)) return result;

    return Result.Ok({ type: "text", content: result.value });
  },
});
