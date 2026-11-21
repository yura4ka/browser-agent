import z from "zod";

export const browserMutations = [
  "click",
  "fillText",
  "clear",
  "setChecked",
  "selectOption",
  "scrollIntoView",
  "scroll",
  "navigate",
  "reload",
] as const;

export const browserTabIdSchema = z.string().regex(/^tab-[a-f0-9]{5}$/);

export const taskCheckpointSchema = z
  .strictObject({
    activeTab: browserTabIdSchema.optional(),
    facts: z
      .array(
        z.strictObject({
          tabId: browserTabIdSchema,
          kind: z.literal("destination-observed"),
          action: z.enum(["navigate", "newTab"]),
          observedBy: z.literal("getAriaSnapshot"),
        }),
      )
      .max(8),
    pending: z
      .array(
        z.strictObject({
          tabId: browserTabIdSchema,
          action: z.enum([...browserMutations, "newTab"]),
          outcome: z.enum(["executed", "uncertain"]),
          condition: z.literal("observe-requested-destination").optional(),
        }),
      )
      .max(8),
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 2 * 1024);

export type TaskCheckpoint = z.infer<typeof taskCheckpointSchema>;
