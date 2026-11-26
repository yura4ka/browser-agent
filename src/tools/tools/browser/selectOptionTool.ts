import { Result } from "@/core/Result";
import { createTool } from "../createTool";
import { selectOptionArgsSchema } from "./schemas";

export const selectOptionExample =
  '{"tabId":"<tab ID>","snapshotId":"<current snapshot ID>","ref":"<select ref>","label":"<exact visible label>"}';

export const selectOptionTool = createTool({
  name: "selectOption",
  description: `Select an option using the current tabId, snapshotId and select ref. Supply exactly one of label, value, or zero-based index. Prefer a unique visible label. Example (replace placeholders): ${selectOptionExample}. Reports the current selected labels and values.`,
  argsSchema: selectOptionArgsSchema,
  execute: async (context, args) => {
    const result = await context.browser.selectOption(context.session, args);
    if (Result.isErr(result)) return result;

    return Result.Ok({ type: "text", content: JSON.stringify(result.value) });
  },
});
