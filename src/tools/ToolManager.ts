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

    const parsedArgs = tool.argsSchema.safeParse(argsResult.value, {
      reportInput: true,
    });
    if (!parsedArgs.success) {
      const missing: string[] = [];
      const corrections = new Set<string>();
      for (const issue of parsedArgs.error.issues) {
        const field = issue.path
          .filter(
            (part): part is string | number =>
              typeof part === "number" ||
              (typeof part === "string" && /^[a-zA-Z]\w{0,30}$/.test(part)),
          )
          .join(".");
        if (
          issue.code === "invalid_type" &&
          issue.input === undefined &&
          field
        ) {
          missing.push(field);
        } else if (issue.code === "unrecognized_keys") {
          corrections.add(
            field
              ? `Remove unsupported fields under ${field}.`
              : "Remove unsupported fields from the arguments.",
          );
        } else if (issue.code === "custom") {
          corrections.add(issue.message);
        } else if (issue.code === "invalid_type" && field) {
          const expected =
            issue.expected === "int" ? "integer" : issue.expected;
          corrections.add(`${field} must be of type ${expected}.`);
        } else if (
          issue.code === "too_small" &&
          typeof issue.minimum === "number" &&
          issue.origin === "number" &&
          field
        ) {
          corrections.add(
            `${field} must be ${issue.inclusive ? "at least" : "greater than"} ${issue.minimum}.`,
          );
        } else if (
          issue.code === "too_big" &&
          typeof issue.maximum === "number" &&
          (issue.origin === "int" || issue.origin === "number") &&
          field
        ) {
          corrections.add(
            `${field} must be ${issue.inclusive ? "at most" : "less than"} ${issue.maximum}.`,
          );
        } else {
          corrections.add(
            field
              ? `Use a valid value for ${field} as defined by the tool schema.`
              : "Pass an arguments object matching the tool schema.",
          );
        }
      }
      if (missing.length)
        corrections.add(`Provide the required fields: ${missing.join(", ")}.`);
      return toolFailure("INVALID_ARGS", tool.name, [...corrections].join(" "));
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
