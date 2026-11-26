import z from "zod";
import { Result } from "@/core/Result";
import { createTool } from "../createTool";

export const newTabTool = createTool({
  name: "newTab",
  description:
    "Open a new tab and navigate it to the requested allowed URL. Reuse an existing tab for the same task instead of restarting. Set separateCopy only if the user explicitly requests a separate tab at the same URL. Observe the returned tab rather than navigating to the URL again.",
  argsSchema: z.strictObject({
    url: z.url(),
    separateCopy: z.boolean().optional(),
  }),
  execute: async (context, args) => {
    const result = await context.browser.createTab(
      context.session,
      args.url,
      context.reportBrowserEvidence,
    );
    if (Result.isErr(result)) return result;
    return Result.Ok({
      type: "text",
      content: `Opened tab ${result.value} and navigated to the requested URL. Next: getAriaSnapshot(${JSON.stringify({ tabId: result.value })}) to verify the destination and page content.`,
    });
  },
});
