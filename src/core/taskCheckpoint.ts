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
          action: z.enum(["navigate", "newTab", "click"]),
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
          condition: z
            .enum([
              "observe-requested-destination",
              "observe-click-destination",
            ])
            .optional(),
        }),
      )
      .max(8),
    linkVisits: z
      .array(
        z.strictObject({
          tabId: browserTabIdSchema,
          sourceHeading: z.string().min(1).max(80),
          label: z.string().min(1).max(80),
          destinationHeading: z.string().min(1).max(80),
        }),
      )
      .max(3)
      .optional(),
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 2 * 1024);

export type TaskCheckpoint = z.infer<typeof taskCheckpointSchema>;
