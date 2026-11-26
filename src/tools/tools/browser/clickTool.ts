import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { elementTargetArgsSchema } from "./schemas";

export const clickTool = createTool({
  name: "click",
  description:
    "Click a returned element. Requires tabId, snapshotId, and a ref from that tab's current observation. If the click should change the UI, take a fresh whole-page snapshot before deciding whether to act again.",
  argsSchema: elementTargetArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.click(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    if (Result.isErr(result)) return result;

    return Result.Ok({
      type: "text",
      content: `Clicked ref ${args.ref} on tab ${args.tabId}. To verify a UI change, call getAriaSnapshot(${JSON.stringify({ tabId: args.tabId })}) and look for the expected change before retrying.`,
    });
  },
});
