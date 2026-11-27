import z from "zod";
import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const fillTextTool = createTool({
  name: "fillText",
  description:
    "Replace field text and report its live value after filling. Password values are masked.",
  argsSchema: elementTargetArgsSchema.extend({ text: z.string() }),
  execute: async (context, args) => {
    const result = await context.browser.fillText(context.session, args);
    if (Result.isErr(result)) return result;

    const { value, matchesRequested, truncated, password } = result.value;
    return Result.Ok({
      type: "text",
      fillTextField: password ? "password" : "plain",
      content: `Current value: ${value}${truncated ? " [truncated]" : ""}\nMatches requested text: ${matchesRequested}`,
    });
  },
});
