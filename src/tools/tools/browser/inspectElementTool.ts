import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const inspectElementTool = createTool({
  name: "inspectElement",
  description:
    "Read allowlisted metadata about a current element ref: tag, role, input type and state, never HTML or field values.",
  argsSchema: elementTargetArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.inspectElement(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    return result.ok
      ? Result.Ok({ type: "text", content: result.value })
      : result;
  },
});
