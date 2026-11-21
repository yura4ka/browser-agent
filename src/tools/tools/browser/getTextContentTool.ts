import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const getTextContentTool = createTool({
  name: "getTextContent",
  description:
    "Read bounded visible text for a current element ref, excluding field values and editable content.",
  argsSchema: elementTargetArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.getTextContent(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    if (Result.isErr(result)) return result;

    return Result.Ok({ type: "text", content: result.value });
  },
});
