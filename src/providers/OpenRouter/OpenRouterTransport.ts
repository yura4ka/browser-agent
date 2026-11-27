import {
  createParser,
  type EventSourceMessage,
  type ParseError,
} from "eventsource-parser";
import type { CanonicalMessage, MessagePart, ToolCall } from "@/core/messages";
import { Result } from "@/core/Result";
import type { ToolDefinition } from "@/tools/types";
import { EventStreamAdapter } from "../transportAdapters/EventStreamAdapter";
import type {
  ChatRequest,
  LLMStreamEvent,
  LLMUsage,
  ProviderDeps,
} from "../types";
import { OpenRouterMessageBuilder } from "./OpenRouterMessageBuilder";
import type {
  OpenRouterAssistantMessage,
  OpenRouterChunk,
  OpenRouterMessage,
  OpenRouterMessagePart,
  OpenRouterSystemMessage,
  OpenRouterToolDefintion,
  OpenRouterUsage,
} from "./types";
import { openRouterChunkSchema } from "./types";

export class OpenRouterTransport extends EventStreamAdapter {
  protected override createParser(options: {
    enqueue: (event: LLMStreamEvent) => void;
  }) {
    let streamClosed = false;
    let usage: LLMUsage | undefined;
    let finishReason: string | undefined;
    const messageBuilder = new OpenRouterMessageBuilder();

    const finalize = () => {
      if (streamClosed) return;
      streamClosed = true;
      const event: LLMStreamEvent = {
        type: "message-complete",
        message: messageBuilder.finalize(),
      };
      if (usage) event.usage = usage;
      if (finishReason !== undefined) event.finishReason = finishReason;
      options.enqueue(event);
    };

    const fail = (error: string) => {
      if (streamClosed) return;
      streamClosed = true;
      options.enqueue({
        type: "error",
        error,
      });
    };

    return createParser({
      onEvent: (event) => {
        if (streamClosed) return;

        if (event.data === "[DONE]") {
          finalize();
          return;
        }

        const chunkResult = this.parseChunk(event);
        if (Result.isErr(chunkResult)) {
          fail(chunkResult.error.message);
          return;
        }

        const chunk = chunkResult.value;
        if (chunk.usage) {
          usage = this.mapUsage(chunk.usage);
        }

        if (chunk.error) {
          fail(chunk.error.message ?? "Stream error");
          return;
        }

        for (const choice of chunk.choices ?? []) {
          const delta = choice.delta;
          if (!delta) continue;

          if (typeof delta.content === "string") {
            options.enqueue({
              type: "text-delta",
              text: delta.content,
            });
          }

          for (const tc of delta.tool_calls ?? []) {
            options.enqueue({
              type: "tool-call-delta",
              call: messageBuilder.parseToolCallDelta(tc),
            });
          }
        }

        finishReason = messageBuilder.applyChunk(chunk) ?? finishReason;
      },
      onComment: (comment) => {
        if (streamClosed) return;
        options.enqueue({
          type: "sse-comment",
          content: comment,
        });
      },
      onError: (error) => {
        fail(this.formatParseError(error));
      },
    });
  }

  protected override async fetchWithStream(
    request: ChatRequest,
    deps: ProviderDeps,
    signal?: AbortSignal,
  ): Promise<Result<Response>> {
    const apiKey = deps.config.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      return Result.fromCanonical("Missing OPENROUTER_API_KEY");
    }

    const cachedToolResultIndexes = this.getCachedToolResultIndexes(
      request.messages,
      deps,
    );

    const response = await Result.fromPromise(
      fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: request.modelId,
          ...(request.modelId === "google/gemma-4-31b-it"
            ? { provider: { only: ["venice"] } }
            : {}),
          messages: request.messages.map((message, index) =>
            this.mapMessage(message, {
              cacheSystemPrompt: this.shouldCacheSystemPrompt(
                message,
                index,
                deps,
              ),
              cacheToolResult: cachedToolResultIndexes.has(index),
            }),
          ),
          tools: request.tools.map(this.mapToolDefinition),
          session_id: request.sessionId,
          stream: true,
        }),
        signal,
      }),
    );

    if (Result.isErr(response)) {
      return Result.fromCanonical(
        "Failed to fetch OpenRouter chat/completions",
      );
    }

    if (!response.value.ok) {
      const error = await Result.fromPromise(response.value.json());
      const detail = error.ok
        ? (
            error.value as {
              error?: { message?: string; code?: string | number };
            }
          )?.error
        : undefined;
      const { status, statusText } = response.value;
      return Result.fromCanonical({
        message: `${status} - ${statusText}. ${detail?.message ?? ""}`,
        code: detail?.code === "context_length_exceeded" ? 413 : status,
      });
    }

    return Result.Ok(response.value);
  }

  private parseChunk(event: EventSourceMessage): Result<OpenRouterChunk> {
    const parsedJson = Result.wrap(() => JSON.parse(event.data) as unknown);
    if (Result.isErr(parsedJson)) {
      return Result.fromCanonical("Invalid OpenRouter stream chunk");
    }

    const parsedChunk = openRouterChunkSchema.safeParse(parsedJson.value);
    if (!parsedChunk.success) {
      return Result.fromCanonical(
        "Invalid OpenRouter stream chunk",
        parsedChunk.error.message,
      );
    }

    return Result.Ok(parsedChunk.data);
  }

  private formatParseError(error: ParseError): string {
    if (error.type === "invalid-retry") {
      return `Invalid SSE retry value: ${error.value}`;
    }

    if (error.type === "unknown-field") {
      return `Invalid SSE field '${error.field}': ${error.value}`;
    }

    return `SSE parse error: ${String(error.type)}`;
  }

  private mapUsage(usage: OpenRouterUsage): LLMUsage {
    return {
      cost: usage.cost ?? 0,
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens,
    };
  }

  private shouldCacheSystemPrompt(
    message: CanonicalMessage,
    index: number,
    deps: ProviderDeps,
  ): boolean {
    const promptCaching = deps.config.preferences.promptCaching;
    return (
      index === 0 &&
      message.role === "system" &&
      promptCaching.enabled &&
      message.content.length >= promptCaching.minCharacters
    );
  }

  private getCachedToolResultIndexes(
    messages: CanonicalMessage[],
    deps: ProviderDeps,
  ): Set<number> {
    const promptCaching = deps.config.preferences.promptCaching;
    if (!promptCaching.enabled) return new Set();

    const indexes: number[] = [];
    for (let index = messages.length - 1; index >= 0; index--) {
      if (
        this.shouldCacheToolResult(messages[index], promptCaching.minCharacters)
      ) {
        indexes.push(index);
        break;
      }
    }

    return new Set(indexes);
  }

  private shouldCacheToolResult(
    message: CanonicalMessage,
    minCharacters: number,
  ): boolean {
    if (message.role !== "tool" || !message.success) return false;
    if (!message.content.every((part) => part.type === "text")) return false;

    const textLength = message.content.reduce(
      (length, part) => length + (part.type === "text" ? part.text.length : 0),
      0,
    );
    return textLength >= minCharacters;
  }

  private mapMessage(
    message: CanonicalMessage,
    options: { cacheSystemPrompt?: boolean; cacheToolResult?: boolean } = {},
  ): OpenRouterMessage {
    switch (message.role) {
      case "system":
        return this.mapSystemMessage(message.content, options);
      case "user":
        return {
          role: "user",
          content: message.content.map((part) => this.mapMessagePart(part)),
        };
      case "assistant": {
        const mapped: OpenRouterAssistantMessage = {
          role: "assistant",
          content: message.content.map((part) => this.mapMessagePart(part)),
        };

        if (message.toolCalls && message.toolCalls.length > 0) {
          mapped.tool_calls = message.toolCalls.map((toolCall) => ({
            type: "function",
            id: toolCall.callId,
            function: {
              name: toolCall.toolName,
              arguments: this.mapToolCallArgs(toolCall),
            },
          }));
        }

        return mapped;
      }
      case "tool": {
        const content = message.content.map((part) =>
          this.mapMessagePart(part),
        );
        if (options.cacheToolResult) {
          return {
            role: "tool",
            tool_call_id: message.toolCallId,
            content: content.map((part) =>
              part.type === "text"
                ? { ...part, cache_control: { type: "ephemeral" } }
                : part,
            ),
          };
        }

        return {
          role: "tool",
          tool_call_id: message.toolCallId,
          content,
        };
      }
    }
  }

  private mapSystemMessage(
    content: string,
    options: { cacheSystemPrompt?: boolean },
  ): OpenRouterSystemMessage {
    if (!options.cacheSystemPrompt) {
      return { role: "system", content: [{ type: "text", text: content }] };
    }

    return {
      role: "system",
      content: [
        {
          type: "text",
          text: content,
          cache_control: { type: "ephemeral" },
        },
      ],
    };
  }

  private mapMessagePart(part: MessagePart): OpenRouterMessagePart {
    switch (part.type) {
      case "text":
        return part;
      case "image":
        return {
          type: "image_url",
          image_url: { url: part.imageUrl },
        };
    }
  }

  private mapToolCallArgs(toolCall: ToolCall): string {
    if (typeof toolCall.args === "string") {
      return toolCall.args;
    }

    const serialized = Result.wrap(() => JSON.stringify(toolCall.args));
    if (Result.isErr(serialized) || serialized.value === undefined) {
      return "";
    }

    return serialized.value;
  }

  private mapToolDefinition(tool: ToolDefinition): OpenRouterToolDefintion {
    return {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
      cache_control: { type: "ephemeral" },
    };
  }
}
