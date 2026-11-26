import z from "zod";
import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { tabIdArgsSchema } from "./schemas";

export const scrollTool = createTool({
  name: "scroll",
  description:
    "Move the viewport by nonzero pixel deltas x or y. Use for visual tasks or content that appears on scroll, not for a truncated ARIA snapshot; use findElements to search beyond that output limit.",
  argsSchema: tabIdArgsSchema
    .extend({
      x: z.number().optional(),
      y: z.number().optional(),
    })
    .refine(({ x = 0, y = 0 }) => x !== 0 || y !== 0, {
      message:
        "Provide a nonzero x or y. To read omitted snapshot entries, use findElements instead.",
    }),
  execute: async (context, args) => {
    const { tabId, x = 0, y = 0 } = args;
    const result = await context.browser.scrollTab(context.session, {
      tabId,
      deltaX: x,
      deltaY: y,
    });
    if (Result.isErr(result)) return result;

    return Result.Ok({
      type: "text",
      content: `Sent a scroll input to ${tabId}. Check for new content with getAriaSnapshot or a viewport screenshot before scrolling again.`,
    });
  },
});
