import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { screenshotOptionsSchema } from "./schemas";

export const screenshotTool = createTool({
  name: "screenshot",
  description:
    "Take a screenshot of a tab or a current element ref. Use only when visual evidence is necessary.",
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
        content: "Took screenshot (will be omitted in the old turns)",
      },
      {
        type: "image",
        url: screenshotResult.value,
      },
    ]);
  },
});
