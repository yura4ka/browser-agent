import type { ToolCall } from "@/core/messages";
import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import type { BrowserEvidence } from "@/services/browser/evidence";
import type { Tool, ToolContext, ToolDefinition, ToolResult } from "./types";

export class ToolManager {
  private tools = new Map<string, Tool<unknown>>();

  addTool<TArgs>(tool: Tool<TArgs>): ToolManager {
    this.tools.set(tool.name, tool as Tool<unknown>);
    return this;
  }

  getTools(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }

  async execute(context: ToolContext, toolCall: ToolCall): Promise<ToolResult> {
    const tool = this.tools.get(toolCall.toolName);
    if (!tool) {
      return toolFailure(
        "INVALID_ARGS",
        "tool name",
        "Choose a registered tool.",
      );
    }

    const argsResult = this.parseArgs(toolCall.args);
    if (Result.isErr(argsResult)) {
      return argsResult;
    }

    const parsedArgs = tool.argsSchema.safeParse(argsResult.value);
    if (!parsedArgs.success) {
      const path = parsedArgs.error.issues[0]?.path ?? [];
      const fields = path
        .filter(
          (part): part is string =>
            typeof part === "string" && /^[a-zA-Z]\w{0,30}$/.test(part),
        )
        .join("/");

      return toolFailure(
        "INVALID_ARGS",
        fields || "arguments",
        "Match the tool schema and remove unsupported fields.",
      );
    }

    try {
      let evidence: BrowserEvidence | undefined;
      const result = await tool.execute(
        {
          ...context,
          reportBrowserEvidence: (value) => {
            evidence = value;
          },
        },
        parsedArgs.data,
      );
      const normalized = result.ok
        ? Result.Ok(Array.isArray(result.value) ? result.value : [result.value])
        : result;
      return evidence ? { ...normalized, evidence } : normalized;
    } catch {
      return toolFailure(
        "ACTION_UNCERTAIN",
        "tool execution",
        "If the tool could have changed state, verify the outcome before retrying.",
      );
    }
  }

  private parseArgs(args: unknown): Result<unknown> {
    if (typeof args !== "string") {
      return Result.Ok(args);
    }

    const parsed = Result.wrap(() => JSON.parse(args));
    if (Result.isErr(parsed)) {
      return toolFailure(
        "INVALID_ARGS",
        "arguments",
        "Pass a valid JSON object matching the tool schema.",
      );
    }

    return Result.Ok(parsed.value);
  }
}
