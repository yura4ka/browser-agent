import z from "zod";
import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const setCheckedTool = createTool({
  name: "setChecked",
  description:
    "Set checkbox or radio checked state and report the live state afterward.",
  argsSchema: elementTargetArgsSchema.extend({ checked: z.boolean() }),
  execute: async (context, args) => {
    const result = await context.browser.setChecked(context.session, args);
    if (Result.isErr(result)) return result;

    return Result.Ok({
      type: "text",
      content: `Current checked state: ${result.value}`,
    });
  },
});
