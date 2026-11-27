import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { findElementsArgsSchema } from "./schemas";

export const findElementsTool = createTool({
  name: "findElements",
  description:
    "Find refs by literal text or role in the current capture, including entries omitted from the overview. scopeRef requires snapshotId and cannot replace text or role. Nearby text is visible context, not a control name; check ambiguous matches before acting. Does not reach uncaptured content, linked pages, or iframes. Use a fresh getAriaSnapshot({tabId}) to verify changes.",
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
