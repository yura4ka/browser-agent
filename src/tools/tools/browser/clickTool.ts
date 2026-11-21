import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const clickTool = createTool({
  name: "click",
  description: "Click a current element ref.",
  argsSchema: elementTargetArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.click(context.session, args);
    if (Result.isErr(result)) return result;

    return Result.Ok({
      type: "text",
      content: "Click executed; verify the expected result.",
    });
  },
});
