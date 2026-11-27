import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { textReadArgsSchema } from "./schemas";

export const getTextContentTool = createTool({
  name: "getTextContent",
  description:
    'Read bounded visible text for a current ref, excluding field values and editable content. Default mode "element" reads the element; mode "section" needs a heading ref and reads following content up to the next equal-or-higher heading in the same region. Reading a link does not follow it. For navigation click the link, then take a fresh snapshot to verify the destination.',
  argsSchema: textReadArgsSchema,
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
