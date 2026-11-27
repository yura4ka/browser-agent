import z from "zod";
import { ariaRoleSchema } from "@/services/browser/ariaRoles";

const id = z.string().min(1).max(80);
export const tabIdArgsSchema = z.strictObject({ tabId: id });
export const elementTargetArgsSchema = tabIdArgsSchema.extend({
  snapshotId: id,
  ref: id,
});

export const textReadArgsSchema = elementTargetArgsSchema.extend({
  mode: z
    .enum(["element", "section"])
    .optional()
    .describe(
      "Defaults to element. Section requires a heading ref and reads the following section in the same region.",
    ),
});

const scopeArgsSchema = tabIdArgsSchema.extend({
  snapshotId: id
    .optional()
    .describe("ID of the current snapshot for this tab."),
  scopeRef: id
    .optional()
    .describe("A returned container ref; requires snapshotId."),
});

export const observationArgsSchema = scopeArgsSchema
  .refine(({ scopeRef, snapshotId }) => !!scopeRef === !!snapshotId, {
    path: ["scopeRef", "snapshotId"],
    message:
      "Provide tabId alone for a fresh whole-page snapshot, or provide both snapshotId and scopeRef for a scoped view.",
  })
  .meta({
    dependentRequired: { scopeRef: ["snapshotId"], snapshotId: ["scopeRef"] },
  });

export const findElementsArgsSchema = scopeArgsSchema
  .extend({
    text: z.string().trim().min(1).max(200).optional(),
    role: ariaRoleSchema.or(z.literal("iframe")).optional(),
  })
  .refine(({ text, role }) => !!text || !!role, {
    path: ["text", "role"],
    message: "Provide literal text, an ARIA role, or both.",
  })
  .refine(({ scopeRef, snapshotId }) => !scopeRef || !!snapshotId, {
    path: ["snapshotId"],
    message: "Provide the current snapshotId when using scopeRef.",
  })
  .meta({
    anyOf: [{ required: ["text"] }, { required: ["role"] }],
    dependentRequired: { scopeRef: ["snapshotId"] },
  });

const selectOptionFields = z.object({
  label: z.string().optional().describe("The exact visible option label."),
  value: z.string().optional().describe("The exact option value."),
  index: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("The zero-based option index."),
});

export const selectOptionArgsSchema = elementTargetArgsSchema
  .extend(selectOptionFields.shape)
  .refine(
    ({ label, value, index }) =>
      [label, value, index].filter((field) => field !== undefined).length === 1,
    {
      message: "Provide exactly one of label, value, or index.",
      // Explain the option requirement even when the target fields are missing.
      when: ({ value }) => selectOptionFields.safeParse(value).success,
    },
  )
  // Three required target fields plus exactly one option; no extra keys.
  .meta({ minProperties: 4, maxProperties: 4 });

const elementScreenshotOptions = z.strictObject({
  animations: z.enum(["disabled", "allow"]).optional(),
  timeout: z.number().min(1).max(5000).optional(),
});

export const screenshotOptionsSchema = z.union([
  tabIdArgsSchema.extend({
    options: elementScreenshotOptions
      .extend({
        fullPage: z.boolean().optional(),
        clip: z
          .strictObject({
            x: z.number().int().min(0),
            y: z.number().int().min(0),
            width: z.number().int().min(1),
            height: z.number().int().min(1),
          })
          .optional(),
      })
      .optional(),
  }),
  elementTargetArgsSchema.extend({
    options: elementScreenshotOptions.optional(),
  }),
]);
