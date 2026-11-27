import type { z } from "zod";
import type { Result } from "@/core/Result";
import type { SessionContext } from "@/core/session";
import type { BrowserService } from "@/services/browser/BrowserService";
import type {
  BrowserEvidence,
  ReportBrowserEvidence,
} from "@/services/browser/evidence";

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type ToolContext = {
  session: SessionContext;
  browser: BrowserService;
  reportBrowserEvidence?: ReportBrowserEvidence;
};

export type ToolResultContent =
  | { type: "text"; content: string; fillTextField?: "plain" | "password" }
  | { type: "image"; url: string };

export type ToolResult = Result<ToolResultContent[]> & {
  evidence?: BrowserEvidence;
};

export type ToolExecute<T> = (
  ctx: ToolContext,
  args: T,
) => Promise<Result<ToolResultContent[] | ToolResultContent>>;

export type Tool<TArgs> = ToolDefinition & {
  argsSchema: z.ZodType<TArgs>;
  execute: ToolExecute<TArgs>;
};
