import z from "zod";
import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { tabIdArgsSchema } from "./schemas";

export const navigateTool = createTool({
  name: "navigate",
  description: "Navigate a tab to a URL.",
  argsSchema: tabIdArgsSchema.extend({ url: z.url() }),
  execute: async (context, args) => {
    const result = await context.browser.navigateTab(
      context.session,
      args.tabId,
      args.url,
      context.reportBrowserEvidence,
    );
    if (Result.isErr(result)) return result;

    return Result.Ok({
      type: "text",
      content: `Navigation executed on tab ${args.tabId}; verify the current page.`,
    });
  },
});
