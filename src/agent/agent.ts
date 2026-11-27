import type {
  AssistantMessage,
  CanonicalMessage,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import { type CanonicalError, Result } from "@/core/Result";
import type {
  AgentSession,
  AgentTurnStatus,
  SessionContext,
} from "@/core/session";
import type { TaskCheckpoint } from "@/core/taskCheckpoint";
import { ToolFailure } from "@/core/toolFailure";
import type { ProviderManager } from "@/providers/ProviderManager";
import type { LLMUsage, SelectedModel } from "@/providers/types";
import type { BrowserService } from "@/services/browser/BrowserService";
import type { ToolManager } from "@/tools/ToolManager";
import type { ToolDefinition, ToolResult } from "@/tools/types";
import type { ContextInput, ContextManager } from "./context/ContextManager";
import { messageBytes } from "./context/projectedMessages";
import { TurnEvidence } from "./context/TurnEvidence";
import { TurnToolRecovery } from "./recovery/TurnToolRecovery";
import { continuationCheckpoint, TurnCheckpoint } from "./TurnCheckpoint";
import type { AgentDeps, AgentEvent } from "./types";

const DEFAULT_MAX_ITERATIONS = 100;
const REQUIRED_REQUEST_LIMIT =
  "The provider rejected the request at its size limit. Stopped rather than dropping the saved prompt, user request, or required recovery and verification context.";

class RequestLimitError extends Error {}

type AssistantResponse = {
  message: AssistantMessage;
  usage?: LLMUsage;
  finishReason?: string;
};

type AssistantRequestFailure = {
  stage: "initial-context" | "request";
  message: string;
};

export class Agent {
  constructor(
    private readonly providers: ProviderManager,
    private readonly tools: ToolManager,
    private readonly context: ContextManager,
    private readonly browser: BrowserService,
  ) {}

  async *runTurn(
    deps: AgentDeps,
    message: UserMessage,
  ): AsyncGenerator<AgentEvent> {
    const selected = deps.selectedModel ?? this.providers.selected;
    if (!selected) {
      yield { type: "error", error: "No model selected" };
      return;
    }

    const maxIterations = deps.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    const startTime = new Date().toISOString();
    const turnMessages: CanonicalMessage[] = [message];
    const toolSession = { sessionId: deps.session.id, config: deps.config };

    const lookup = (tabId: string) =>
      this.browser.observationEvidence(toolSession, tabId);

    const previous = continuationCheckpoint(
      message,
      deps.session.turns.at(-1)?.checkpoint,
    );

    const checkpoint = new TurnCheckpoint(previous);

    const recovery = new TurnToolRecovery(
      lookup,
      previous?.pending.map(({ tabId }) => tabId),
    );

    const evidence = new TurnEvidence();

    const finish = (
      status: AgentTurnStatus,
      error?: string,
      finishReason?: string,
    ) =>
      this.appendTurn(
        deps.session,
        selected,
        startTime,
        turnMessages,
        status,
        error,
        checkpoint.snapshot(),
        finishReason,
      );

    try {
      for (let iteration = 0; iteration < maxIterations; iteration++) {
        if (deps.signal?.aborted) {
          finish("aborted", "Aborted");
          yield { type: "error", error: "Aborted" };
          return;
        }

        const assistantResult = yield* this.requestAssistant(selected, deps, {
          session: deps.session,
          newMessage: message,
          turnMessages,
          evidence,
          lookup,
          activeTab: checkpoint.activeTab,
          checkpoint: checkpoint.snapshot(),
          verification: recovery.verificationSnapshots,
          loopRecovery: recovery.handoff,
        });

        const failedBeforeRequest =
          Result.isErr(assistantResult) &&
          assistantResult.error.stage === "initial-context";

        if (deps.signal?.aborted && !failedBeforeRequest) {
          finish("aborted", "Aborted");
          yield { type: "error", error: "Aborted" };
          return;
        }

        if (Result.isErr(assistantResult)) {
          const { message: error } = assistantResult.error;
          finish("failed", error);
          yield { type: "error", error };
          return;
        }

        const {
          message: assistantMessage,
          usage,
          finishReason,
          recoverySnapshots,
        } = assistantResult.value;

        recovery.startIteration(recoverySnapshots);

        if (usage) {
          this.addUsage(deps.session, usage);
        }

        turnMessages.push(assistantMessage);

        const toolCalls = assistantMessage.toolCalls ?? [];
        if (toolCalls.length === 0) {
          const hasContent = assistantMessage.content.some(
            (part) => part.type === "image" || part.text.trim().length > 0,
          );

          if (!hasContent) {
            const error = "The provider returned an empty final reply.";
            finish("failed", error, finishReason);
            yield { type: "error", error };
            return;
          }

          finish("completed", undefined, finishReason);
          yield { type: "done" };
          return;
        }

        const toolBatch = yield* this.executeToolCalls(toolCalls, {
          session: toolSession,
          signal: deps.signal,
          turnMessages,
          checkpoint,
          evidence,
          recovery,
        });

        if (Result.isErr(toolBatch)) {
          const { message: error } = toolBatch.error;
          finish("failed", error);
          yield { type: "error", error };
          return;
        }
      }

      const error = `Agent stopped after ${maxIterations} iterations`;
      finish("max_iterations", error);
      yield {
        type: "error",
        error,
      };
    } catch (error) {
      const message = deps.signal?.aborted
        ? "Aborted"
        : this.errorToMessage(error);
      finish(deps.signal?.aborted ? "aborted" : "failed", message);
      yield {
        type: "error",
        error: message,
      };
    }
  }

  private async *requestAssistant(
    selected: SelectedModel,
    deps: AgentDeps,
    input: ContextInput,
  ): AsyncGenerator<
    AgentEvent,
    Result<
      AssistantResponse & { recoverySnapshots: ReadonlyMap<string, string> },
      AssistantRequestFailure
    >
  > {
    const tools = this.tools.getTools();
    const contextInput = {
      ...input,
      contextLength: selected.model.contextLength,
      toolTokens: tools.length ? Math.ceil(messageBytes(tools) / 2) : 0,
      availableTools: new Set(tools.map(({ name }) => name)),
    };
    const projection = this.context.buildContext(contextInput);
    if (Result.isErr(projection)) {
      return Result.Err({
        stage: "initial-context",
        message: projection.error.message,
      });
    }

    let { recoverySnapshots } = projection.value;
    let response = yield* this.streamAssistantMessage(
      selected,
      deps,
      projection.value.messages,
      tools,
    );

    const shouldRetry =
      Result.isErr(response) &&
      response.error instanceof RequestLimitError &&
      !deps.signal?.aborted;

    if (shouldRetry) {
      const tighter = this.context.buildContext(contextInput, "tight");
      if (Result.isErr(tighter)) {
        return Result.Err({ stage: "request", message: tighter.error.message });
      }

      const reducesRequestSize =
        messageBytes(tighter.value.messages) <
        messageBytes(projection.value.messages);

      if (reducesRequestSize) {
        recoverySnapshots = tighter.value.recoverySnapshots;
        response = yield* this.streamAssistantMessage(
          selected,
          deps,
          tighter.value.messages,
          tools,
        );
      }
    }

    if (Result.isErr(response)) {
      const message =
        response.error instanceof RequestLimitError
          ? REQUIRED_REQUEST_LIMIT
          : response.error.message;
      return Result.Err({ stage: "request", message });
    }

    return Result.Ok({ ...response.value, recoverySnapshots });
  }

  private async *executeToolCalls(
    toolCalls: readonly ToolCall[],
    {
      session,
      signal,
      turnMessages,
      checkpoint,
      evidence,
      recovery,
    }: {
      session: SessionContext;
      signal?: AbortSignal;
      turnMessages: CanonicalMessage[];
      checkpoint: TurnCheckpoint;
      evidence: TurnEvidence;
      recovery: TurnToolRecovery;
    },
  ): AsyncGenerator<AgentEvent, Result<void>> {
    for (const toolCall of toolCalls) {
      signal?.throwIfAborted();
      yield { type: "tool-call", call: toolCall };
      signal?.throwIfAborted();

      const toolResult = await recovery.execute(toolCall, () =>
        this.tools.execute({ browser: this.browser, session }, toolCall),
      );

      const toolMessage = this.createToolResultMessage(toolCall, toolResult);
      turnMessages.push(toolMessage);
      checkpoint.record(toolCall, toolResult);
      evidence.record(toolMessage, toolResult);

      const { evidence: _browserEvidence, ...publicResult } = toolResult;
      yield {
        type: "tool-result",
        callId: toolCall.callId,
        result: publicResult,
      };
    }

    const failure = recovery.finishIteration();
    return failure ? Result.Err(failure) : Result.Ok(undefined);
  }

  private async *streamAssistantMessage(
    selected: SelectedModel,
    deps: AgentDeps,
    messages: CanonicalMessage[],
    tools: ToolDefinition[],
  ): AsyncGenerator<
    AgentEvent,
    Result<AssistantResponse, CanonicalError | RequestLimitError>,
    unknown
  > {
    let streamedText = false;
    for await (const event of selected.provider.streamChat(
      {
        modelId: selected.model.id,
        messages,
        tools,
        sessionId: deps.session.id,
      },
      { config: deps.config, registrationKey: selected.registrationKey },
      deps.signal,
    )) {
      if (event.type === "text-delta") {
        streamedText ||= !!event.text;
        yield { type: "assistant-text", text: event.text };
        continue;
      }

      if (event.type === "sse-comment") {
        yield { type: "sse-comment", content: event.content };
        continue;
      }

      if (event.type === "message-complete") {
        const { message, usage, finishReason } = event;
        return Result.Ok({ message, usage, finishReason });
      }

      if (event.type === "error") {
        if (
          !streamedText &&
          (event.details?.status === 413 ||
            event.details?.code === "context_length_exceeded")
        ) {
          return Result.Err(new RequestLimitError(event.error));
        }
        return Result.fromCanonical(event.error);
      }
    }

    return Result.fromCanonical(
      "Provider stream ended without a completed message",
    );
  }

  private addUsage(session: AgentSession, usage: LLMUsage): void {
    session.context = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    };
    session.usage = {
      cost: session.usage.cost + (usage.cost ?? 0),
      inputTokens: session.usage.inputTokens + usage.inputTokens,
      outputTokens: session.usage.outputTokens + usage.outputTokens,
      totalTokens: session.usage.totalTokens + usage.totalTokens,
    };
  }

  private appendTurn(
    session: AgentSession,
    selected: SelectedModel,
    startTime: string,
    messages: CanonicalMessage[],
    status: AgentTurnStatus,
    error?: string,
    checkpoint?: TaskCheckpoint,
    finishReason?: string,
  ): void {
    session.turns.push({
      startTime,
      endTime: new Date().toISOString(),
      status,
      ...(error ? { error } : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      provider: {
        id: selected.provider.id,
        displayName: selected.provider.displayName,
      },
      model: {
        id: selected.model.id,
        displayName: selected.model.displayName,
      },
      messages,
    });
  }

  private createToolResultMessage(
    toolCall: ToolCall,
    result: ToolResult,
  ): ToolResultMessage {
    if (Result.isErr(result)) {
      return {
        role: "tool",
        toolCallId: toolCall.callId,
        toolName: toolCall.toolName,
        success: false,
        content: [{ type: "text", text: this.formatToolError(result.error) }],
        ...(result.error instanceof ToolFailure &&
        result.error.kind === "INVALID_ARGS"
          ? { validationHint: result.error.hint }
          : {}),
      };
    }

    const readback = result.value[0];
    const fillTextField =
      toolCall.toolName === "fillText" && readback?.type === "text"
        ? readback.fillTextField
        : undefined;
    return {
      role: "tool",
      toolCallId: toolCall.callId,
      toolName: toolCall.toolName,
      success: true,
      ...(fillTextField && { fillTextField }),
      content: result.value.map((t) =>
        t.type === "text"
          ? { type: "text", text: t.content }
          : { type: "image", imageUrl: t.url },
      ),
    };
  }

  private formatToolError(error: CanonicalError): string {
    if (error.hint) {
      return `${error.message} (${error.hint})`;
    }

    return error.message;
  }

  private errorToMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
  }
}
