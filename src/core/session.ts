import z from "zod";
import type { UserConfig } from "./config";
import { canonicalMessageSchema } from "./messages";
import { taskCheckpointSchema } from "./taskCheckpoint";

export type SessionContext = {
  sessionId: string;
  config: UserConfig;
};

export const agentTurnStatusSchema = z.enum([
  "completed",
  "failed",
  "aborted",
  "max_iterations",
]);

export const agentTurnSchema = z.strictObject({
  startTime: z.string(),
  endTime: z.string(),
  status: agentTurnStatusSchema,
  error: z.string().optional(),
  finishReason: z.string().optional(),
  provider: z.strictObject({
    id: z.string(),
    displayName: z.string(),
  }),
  model: z.strictObject({
    id: z.string(),
    displayName: z.string(),
  }),
  messages: z.array(canonicalMessageSchema),
  checkpoint: taskCheckpointSchema.optional(),
});

export const agentContextSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});

export const agentUsageSchema = agentContextSchema.extend({
  cost: z.number().nonnegative(),
});

export const EMPTY_AGENT_CONTEXT = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
} satisfies z.infer<typeof agentContextSchema>;

export const EMPTY_AGENT_USAGE = {
  ...EMPTY_AGENT_CONTEXT,
  cost: 0,
} satisfies z.infer<typeof agentUsageSchema>;

export const agentSessionSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  systemPrompt: z.string(),
  selectedModel: z.strictObject({
    providerId: z.string(),
    modelId: z.string(),
    registrationKey: z.uuid().optional(),
  }),
  turns: z.array(agentTurnSchema),
  context: agentContextSchema,
  usage: agentUsageSchema.default(EMPTY_AGENT_USAGE),
});

export type AgentTurnStatus = z.infer<typeof agentTurnStatusSchema>;
export type AgentTurn = z.infer<typeof agentTurnSchema>;
export type AgentUsage = z.infer<typeof agentUsageSchema>;
export type AgentSession = z.infer<typeof agentSessionSchema>;
