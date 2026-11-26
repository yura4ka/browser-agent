import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { findElementsArgsSchema } from "./schemas";

export const findElementsTool = createTool({
  name: "findElements",
  description:
    "Find refs in the current observation, including entries omitted from a truncated overview. Requires text, role, or both. scopeRef is optional, requires snapshotId, and cannot replace text or role. Matches may be non-actionable text. Does not search linked pages or iframes. Use a fresh getAriaSnapshot({tabId}) to verify UI changes.",
  argsSchema: findElementsArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.findElements(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    return result.ok
      ? Result.Ok({ type: "text", content: result.value })
      : result;
  },
});
