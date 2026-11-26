import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { findElementsArgsSchema } from "./schemas";

export const findElementsTool = createTool({
  name: "findElements",
  description:
    "Find candidate refs by literal name/text, ARIA role, or both, including entries omitted from a truncated overview. Results may be cached; refresh with getAriaSnapshot({tabId}) to check for UI changes. Optionally narrow by current scopeRef and snapshotId. Does not act or search inside iframes.",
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
