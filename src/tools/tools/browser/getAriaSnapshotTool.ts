import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { observationArgsSchema } from "./schemas";

export const getAriaSnapshotTool = createTool({
  name: "getAriaSnapshot",
  description:
    "Observe a tab and get current element refs. Pass snapshotId and scopeRef together to see a narrower area.",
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
