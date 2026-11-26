import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const getTextContentTool = createTool({
  name: "getTextContent",
  description:
    "Read bounded visible text for a current element ref, excluding field values and editable content. Reads text on the current page only. On a link, this returns its label, not its destination. To view a relevant destination, click the link and take a fresh snapshot.",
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
