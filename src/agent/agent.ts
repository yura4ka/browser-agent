import type {
  AssistantMessage,
  CanonicalMessage,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import { type CanonicalError, Result } from "@/core/Result";
import type { AgentSession, AgentTurnStatus } from "@/core/session";
import type { TaskCheckpoint } from "@/core/taskCheckpoint";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import type { ProviderManager } from "@/providers/ProviderManager";
import type { LLMUsage, SelectedModel } from "@/providers/types";
import type { BrowserService } from "@/services/browser/BrowserService";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
} from "@/services/browser/evidence";
import type { ToolManager } from "@/tools/ToolManager";
import type { ToolResult } from "@/tools/types";
import { browserTabId, isBrowserMutation } from "./browserCalls";
import type { ContextManager } from "./ContextManager";
import { continuationCheckpoint, TurnCheckpoint } from "./TurnCheckpoint";
import {
  isSearchRefinement,
  type ReadRecovery,
  TurnToolRecovery,
} from "./TurnToolRecovery";
import type { AgentDeps, AgentEvent } from "./types";

const DEFAULT_MAX_ITERATIONS = 100;
const REQUIRED_REQUEST_LIMIT =
  "The provider rejected the saved prompt and current request (including attachments) because they exceed its request limit.";

class RequestLimitError extends Error {}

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

    const evidence = new Map<ToolResultMessage, BrowserEvidence>();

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
      let refreshedRecovery: ReadRecovery | undefined;
      let attemptedSearchRecovery: ReadRecovery | undefined;
      for (let iteration = 0; iteration < maxIterations; iteration++) {
        if (deps.signal?.aborted) {
          finish("aborted", "Aborted");
          yield { type: "error", error: "Aborted" };
          return;
        }

        const readRecovery = refreshedRecovery ?? recovery.takeReadRecovery();
        const projection = this.context.buildContext({
          session: deps.session,
          newMessage: message,
          turnMessages,
          evidence,
          lookup,
          activeTab: checkpoint.activeTab,
          checkpoint: checkpoint.snapshot(),
          refreshRequired: recovery.needsVerification,
          readRecovery,
        });

        if (!projection.ok) {
          finish("failed", projection.error.message);
          yield { type: "error", error: projection.error.message };
          return;
        }

        let { recoverySnapshots } = projection.value;
        let assistantResult = yield* this.streamAssistantMessage(
          selected,
          deps,
          projection.value.messages,
          readRecovery?.toolName === "getTextContent"
            ? readRecovery.toolName
            : undefined,
        );

        if (
          !assistantResult.ok &&
          assistantResult.error instanceof RequestLimitError
        ) {
          if (
            !readRecovery &&
            projection.value.messages.length > 2 &&
            !deps.signal?.aborted
          ) {
            recoverySnapshots = new Map();
            assistantResult = yield* this.streamAssistantMessage(
              selected,
              deps,
              [{ role: "system", content: deps.session.systemPrompt }, message],
            );
          }
          if (
            !assistantResult.ok &&
            assistantResult.error instanceof RequestLimitError
          ) {
            assistantResult = Result.fromCanonical(
              readRecovery
                ? "The provider rejected the read recovery context. Stopped rather than retrying without the browser evidence."
                : REQUIRED_REQUEST_LIMIT,
            );
          }
        }

        if (Result.isErr(assistantResult) || deps.signal?.aborted) {
          const aborted = deps.signal?.aborted;
          const error =
            !aborted && Result.isErr(assistantResult)
              ? assistantResult.error.message
              : "Aborted";
          finish(aborted ? "aborted" : "failed", error);
          yield { type: "error", error };
          return;
        }

        const {
          message: assistantMessage,
          usage,
          finishReason,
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

        let advancedRecovery = false;
        let refreshedSnapshot = false;
        let refinedSearch = false;
        for (const toolCall of toolCalls) {
          if (deps.signal?.aborted) {
            finish("aborted", "Aborted");
            yield { type: "error", error: "Aborted" };
            return;
          }

          yield { type: "tool-call", call: toolCall };
          deps.signal?.throwIfAborted();

          const recoveringRead =
            !refinedSearch && readRecovery?.toolName === toolCall.toolName;
          const tryRefinement =
            recoveringRead &&
            readRecovery?.toolName === "findElements" &&
            attemptedSearchRecovery !== readRecovery &&
            isSearchRefinement(readRecovery, toolCall);
          if (tryRefinement) attemptedSearchRecovery = readRecovery;

          const toolResult: ToolResult =
            recoveringRead && !tryRefinement
              ? toolFailure(
                  "NO_PROGRESS_LIMIT",
                  `${toolCall.toolName} was repeated during recovery`,
                  "Use the current page to choose another authorized step.",
                )
              : await recovery.execute(toolCall, () =>
                  this.tools.execute(
                    { browser: this.browser, session: toolSession },
                    toolCall,
                  ),
                );

          const toolMessage = this.createToolResultMessage(
            toolCall,
            toolResult,
          );
          turnMessages.push(toolMessage);
          checkpoint.record(toolCall, toolResult);

          const { evidence: browserEvidence, ...publicResult } = toolResult;
          if (browserEvidence) evidence.set(toolMessage, browserEvidence);
          if (tryRefinement && toolResult.ok) {
            refinedSearch = recovery.isNewSearchEvidence(browserEvidence);
            advancedRecovery ||= refinedSearch;
          }
          if (readRecovery && browserTabId(toolCall) === readRecovery.tabId) {
            if (isBrowserMutation(toolCall.toolName)) {
              advancedRecovery ||=
                toolResult.ok ||
                (toolResult.error instanceof ToolFailure &&
                  toolResult.error.kind === "ACTION_UNCERTAIN");
            }
            refreshedSnapshot ||=
              toolResult.ok &&
              !!browserEvidence &&
              isRecoverySnapshot(browserEvidence) &&
              browserEvidence.tabId === readRecovery.tabId;
          }

          yield {
            type: "tool-result",
            callId: toolCall.callId,
            result: publicResult,
          };

          if (
            !toolResult.ok &&
            toolResult.error instanceof ToolFailure &&
            (toolResult.error.kind === "NO_PROGRESS_LIMIT" ||
              toolResult.error.kind === "RETRY_LIMIT")
          ) {
            const error = toolResult.error.message;
            finish("failed", error);
            yield { type: "error", error };
            return;
          }
        }
        if (readRecovery && !advancedRecovery) {
          if (
            !refreshedRecovery &&
            !recoverySnapshots.has(readRecovery.tabId) &&
            refreshedSnapshot
          ) {
            refreshedRecovery = readRecovery;
            continue;
          }
          const error = `NO_PROGRESS_LIMIT: ${readRecovery.toolName} repeated without finding a verified next step`;
          finish("failed", error);
          yield { type: "error", error };
          return;
        }
        refreshedRecovery = undefined;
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

  private async *streamAssistantMessage(
    selected: SelectedModel,
    deps: AgentDeps,
    messages: CanonicalMessage[],
    withheldTool?: ReadRecovery["toolName"],
  ): AsyncGenerator<
    AgentEvent,
    Result<
      { message: AssistantMessage; usage?: LLMUsage; finishReason?: string },
      CanonicalError | RequestLimitError
    >,
    unknown
  > {
    let streamedText = false;
    for await (const event of selected.provider.streamChat(
      {
        modelId: selected.model.id,
        messages,
        tools: this.tools
          .getTools()
          .filter(({ name }) => name !== withheldTool),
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
    session.usage = {
      cost: session.usage.cost + (usage?.cost ?? 0),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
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
      };
    }

    return {
      role: "tool",
      toolCallId: toolCall.callId,
      toolName: toolCall.toolName,
      success: true,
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
