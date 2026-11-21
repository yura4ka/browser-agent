import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { findElementsArgsSchema } from "./schemas";

export const findElementsTool = createTool({
  name: "findElements",
  description:
    "Find candidate refs by literal name/text and/or ARIA role. Optionally narrow to a current scopeRef and snapshotId. Never acts on a candidate.",
  argsSchema: findElementsArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.findElements(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    return result.ok
      ? Result.Ok({ type: "text", content: result.value })
      : result;
  },
});
