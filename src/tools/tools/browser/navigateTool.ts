import z from "zod";
import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { tabIdArgsSchema } from "./schemas";

export const navigateTool = createTool({
  name: "navigate",
  description:
    "Navigate an existing tab to an allowed URL. Requires tabId and url. After navigation, take a fresh snapshot; do not navigate again just to check the destination.",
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
      content: `Navigation executed on tab ${args.tabId}. Next: getAriaSnapshot(${JSON.stringify({ tabId: args.tabId })}) to verify the destination and page content.`,
    });
  },
});
