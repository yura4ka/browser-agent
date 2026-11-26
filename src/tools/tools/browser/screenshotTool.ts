import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { screenshotOptionsSchema } from "./schemas";

export const screenshotTool = createTool({
  name: "screenshot",
  description:
    "Take a viewport screenshot with tabId alone when the visual layout is unclear from the accessibility snapshot (for example, an overlay or unlabeled control). Screenshots do not issue element refs. You can also capture an element with its current snapshotId and ref.",
  argsSchema: screenshotOptionsSchema,
  execute: async (context, args) => {
    const screenshotResult = await context.browser.screenshot(
      context.session,
      args,
      context.reportBrowserEvidence,
    );
    if (Result.isErr(screenshotResult)) return screenshotResult;

    return Result.Ok([
      {
        type: "text",
        content: "Screenshot captured. Use a current element ref to act.",
      },
      {
        type: "image",
        url: screenshotResult.value,
      },
    ]);
  },
});
