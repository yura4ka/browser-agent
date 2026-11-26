import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const inspectElementTool = createTool({
  name: "inspectElement",
  description:
    "Read metadata and live form state for a current element ref: text field value, checked state, or selected options. Password values are masked. Does not return HTML or hidden input values.",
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
