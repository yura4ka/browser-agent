import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { observationArgsSchema } from "./schemas";

export const getAriaSnapshotTool = createTool({
  name: "getAriaSnapshot",
  description:
    "Capture fresh main-page controls and structure with tabId alone, including after UI changes. Add both snapshotId and scopeRef for a narrower view that may reuse cached data. Results label the generation fresh or cached; cached views cannot verify changes. Iframe content is not supported.",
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
