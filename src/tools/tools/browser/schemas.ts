import z from "zod";
import { ariaRoleSchema } from "@/services/browser/ariaRoles";

const id = z.string().min(1).max(80);
export const tabIdArgsSchema = z.strictObject({ tabId: id });
export const elementTargetArgsSchema = tabIdArgsSchema.extend({
  snapshotId: id,
  ref: id,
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

export const selectOptionArgsSchema = z.discriminatedUnion("type", [
  elementTargetArgsSchema.extend({
    type: z.literal("value"),
    value: z.string(),
  }),
  elementTargetArgsSchema.extend({
    type: z.literal("label"),
    label: z.string(),
  }),
  elementTargetArgsSchema.extend({
    type: z.literal("index"),
    index: z.number().int().min(0),
  }),
]);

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
