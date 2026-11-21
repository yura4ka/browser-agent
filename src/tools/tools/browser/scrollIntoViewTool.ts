import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const scrollIntoViewTool = createTool({
  name: "scrollIntoView",
  description: "Scroll a current element ref into view if needed.",
  argsSchema: elementTargetArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.scrollIntoView(context.session, args);
    if (Result.isErr(result)) return result;

    return Result.Ok({ type: "text", content: "Scrolled element into view" });
  },
});
