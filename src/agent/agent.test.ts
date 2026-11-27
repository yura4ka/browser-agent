import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import z from "zod";
import type { UserConfig } from "@/core/config";
import type { AssistantMessage, UserMessage } from "@/core/messages";
import { Result } from "@/core/Result";
import {
  type AgentSession,
  EMPTY_AGENT_CONTEXT,
  EMPTY_AGENT_USAGE,
} from "@/core/session";
import { toolFailure } from "@/core/toolFailure";
import { LLMProvider } from "@/providers/LLMProvider";
import { ProviderManager } from "@/providers/ProviderManager";
import type {
  ChatRequest,
  LLMStreamEvent,
  ModelDescriptor,
} from "@/providers/types";
import { BrowserRuntime } from "@/services/browser/BrowserRuntime";
import { BrowserService } from "@/services/browser/BrowserService";
import { JsonSessionStore } from "@/storage/JsonSessionStore";
import { ToolManager } from "@/tools/ToolManager";
import { createBrowserToolManager } from "@/tools/tools/browser";
import { selectOptionArgsSchema } from "@/tools/tools/browser/schemas";
import { createTool } from "@/tools/tools/createTool";
import { Agent } from "./agent";
import { ContextManager } from "./context/ContextManager";
import type { AgentEvent } from "./types";

const config: UserConfig = {
  env: {},
  preferences: {
    allowedUrls: [],
    autoAllowAllTabs: false,
    promptCaching: { enabled: false, minCharacters: 2048 },
  },
};

const testModel: ModelDescriptor = {
  providerId: "test-provider",
  id: "test-model",
  canonicalSlug: "test-model",
  displayName: "Test Model",
  pricing: { input: 0, output: 0 },
};

type ScriptedResponse =
  | LLMStreamEvent[]
  | ((request: ChatRequest) => LLMStreamEvent[]);

class TestProvider extends LLMProvider {
  constructor(responses: ScriptedResponse[], requests: ChatRequest[]) {
    super(
      { id: "test-provider", displayName: "Test Provider" },
      {
        discoverModels: async () => Result.Ok([testModel]),
      },
      {
        streamChat: async function* (request) {
          requests.push(request);

          const response = responses.shift();
          for (const event of (typeof response === "function"
            ? response(request)
            : response) ?? []) {
            yield event;
          }
        },
      },
    );
  }
}

class ThrowingProvider extends LLMProvider {
  constructor(requests: ChatRequest[]) {
    super(
      { id: "test-provider", displayName: "Test Provider" },
      {
        discoverModels: async () => Result.Ok([testModel]),
      },
      {
        streamChat: async function* (request) {
          requests.push(request);
          if (request.modelId === "never") {
            yield { type: "sse-comment", content: "unused" };
          }
          throw new Error("provider exploded");
        },
      },
    );
  }
}

function createSession(input: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "session-id",
    title: "Session",
    systemPrompt: "System prompt",
    selectedModel: {
      providerId: "test-provider",
      modelId: "test-model",
    },
    turns: [],
    context: EMPTY_AGENT_CONTEXT,
    usage: EMPTY_AGENT_USAGE,
    ...input,
  };
}

function userMessage(text: string): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
  };
}

function assistantMessage(
  text: string,
  toolCalls: AssistantMessage["toolCalls"] = [],
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    toolCalls,
  };
}

function projectedBrowserData(request: ChatRequest, label: string): string[] {
  return request.messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((part) =>
          part.type === "text" && part.text.startsWith(`[${label}`)
            ? [part.text.split("\n")[1]]
            : [],
        )
      : [],
  );
}

async function createProviderManager(responses: ScriptedResponse[]): Promise<{
  providers: ProviderManager;
  requests: ChatRequest[];
}> {
  const requests: ChatRequest[] = [];
  const providers = new ProviderManager().add(
    new TestProvider(responses, requests),
  );

  await providers.initAll(config);
  providers.select(testModel.providerId, testModel.id);
  return { providers, requests };
}

async function createThrowingProviderManager(): Promise<{
  providers: ProviderManager;
  requests: ChatRequest[];
}> {
  const requests: ChatRequest[] = [];
  const providers = new ProviderManager().add(new ThrowingProvider(requests));

  await providers.initAll(config);
  providers.select(testModel.providerId, testModel.id);
  return { providers, requests };
}

async function collectEvents(
  stream: AsyncGenerator<AgentEvent>,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];

  for await (const event of stream) {
    events.push(event);
  }

  return events;
}

function createAgent(providers: ProviderManager, tools = new ToolManager()) {
  return new Agent(
    providers,
    tools,
    new ContextManager(),
    {} as BrowserService,
  );
}

test("interrupted partial tool calls never execute and user cancellation is saved as aborted", async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    const { providers } = await createProviderManager([
      [
        { type: "text-delta", text: "partial" },
        {
          type: "tool-call-delta",
          call: {
            index: 0,
            callId: "call",
            toolNamePart: "fixture",
            argsPart: "{}",
          },
        },
        { type: "error", error: "Stream interrupted" },
      ],
    ]);
    let executions = 0;
    const tools = new ToolManager().addTool(
      createTool({
        name: "fixture",
        description: "Unit test",
        argsSchema: z.object({}),
        execute: async () => {
          executions++;
          return Result.Ok({ type: "text", content: "fixture" });
        },
      }),
    );
    const session = createSession();
    const events = createAgent(providers, tools).runTurn(
      { config, session, signal: controller.signal },
      userMessage("test"),
    );
    expect((await events.next()).value).toEqual({
      type: "assistant-text",
      text: "partial",
    });
    if (abort) controller.abort();
    expect(await collectEvents(events)).toMatchObject([{ type: "error" }]);
    expect(executions).toBe(0);
    expect(session.turns[0].status).toBe(abort ? "aborted" : "failed");
  }
});

describe("Agent", () => {
  test("cancelling after a tool-call event stops the batch before dispatch", async () => {
    const controller = new AbortController();
    const session = createSession();
    const firstCall = { callId: "first", toolName: "fixture", args: "{}" };
    const secondCall = { ...firstCall, callId: "second" };
    const reply = assistantMessage("", [firstCall, secondCall]);
    const { providers, requests } = await createProviderManager([
      [{ type: "message-complete", message: reply }],
    ]);
    let executions = 0;
    const tools = new ToolManager().addTool(
      createTool({
        name: "fixture",
        description: "Unit test",
        argsSchema: z.object({}),
        execute: async () => {
          executions++;
          return Result.Ok({ type: "text", content: "fixture" });
        },
      }),
    );
    const message = userMessage("Use a tool");
    const events = createAgent(providers, tools).runTurn(
      { session, config, signal: controller.signal },
      message,
    );

    expect((await events.next()).value).toEqual({
      type: "tool-call",
      call: firstCall,
    });
    controller.abort();

    expect(await collectEvents(events)).toEqual([
      { type: "error", error: "Aborted" },
    ]);
    expect(executions).toBe(0);
    expect(requests).toHaveLength(1);
    expect(session.turns).toHaveLength(1);
    expect(session.turns[0]).toMatchObject({
      status: "aborted",
      error: "Aborted",
      messages: [message, reply],
    });
  });

  test("streams a completed assistant response and appends a turn", async () => {
    const session = createSession();
    const { providers, requests } = await createProviderManager([
      [
        { type: "text-delta", text: "Hello" },
        {
          type: "message-complete",
          message: assistantMessage("Hello"),
          usage: {
            cost: 0.001,
            inputTokens: 10,
            outputTokens: 3,
            totalTokens: 13,
          },
        },
      ],
    ]);
    const agent = createAgent(providers);

    const events = await collectEvents(
      agent.runTurn({ session, config }, userMessage("Hi")),
    );

    expect(events).toEqual([
      { type: "assistant-text", text: "Hello" },
      { type: "done" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages).toEqual([
      { role: "system", content: "System prompt" },
      userMessage("Hi"),
    ]);
    expect(session.turns).toHaveLength(1);
    expect(session.turns[0]?.status).toBe("completed");
    expect(session.turns[0]?.messages).toEqual([
      userMessage("Hi"),
      assistantMessage("Hello"),
    ]);
    expect(session.usage).toEqual({
      cost: 0.001,
      inputTokens: 10,
      outputTokens: 3,
      totalTokens: 13,
    });
  });

  test("executes tool calls and continues with tool results in context", async () => {
    const session = createSession();
    const toolManager = new ToolManager().addTool(
      createTool({
        name: "test_tool",
        description: "Returns a test value.",
        argsSchema: z.strictObject({ value: z.string() }),
        execute: async (_context, args) =>
          Result.Ok({ type: "text", content: `tool:${args.value}` }),
      }),
    );
    const toolCall = {
      callId: "call-1",
      toolName: "test_tool",
      args: '{"value":"abc"}',
    };
    const firstAssistant = assistantMessage("", [toolCall]);
    const finalAssistant = assistantMessage("Done");
    const { providers, requests } = await createProviderManager([
      [
        {
          type: "message-complete",
          message: firstAssistant,
          usage: {
            cost: 0.125,
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
          },
        },
      ],
      [
        { type: "text-delta", text: "Done" },
        {
          type: "message-complete",
          message: finalAssistant,
          usage: {
            cost: 0.25,
            inputTokens: 20,
            outputTokens: 2,
            totalTokens: 22,
          },
        },
      ],
    ]);
    const agent = createAgent(providers, toolManager);

    const events = await collectEvents(
      agent.runTurn({ session, config }, userMessage("Use a tool")),
    );

    expect(events).toEqual([
      { type: "tool-call", call: toolCall },
      {
        type: "tool-result",
        callId: "call-1",
        result: Result.Ok([{ type: "text", content: "tool:abc" }]),
      },
      { type: "assistant-text", text: "Done" },
      { type: "done" },
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools?.[0]?.name).toBe("test_tool");
    expect(requests[1]?.messages.at(-2)).toEqual(firstAssistant);
    expect(requests[1]?.messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "call-1",
      toolName: "test_tool",
      success: true,
      content: [{ type: "text", text: "tool:abc" }],
    });
    expect(session.turns[0]?.status).toBe("completed");
    expect(session.turns[0]?.messages).toEqual([
      userMessage("Use a tool"),
      firstAssistant,
      {
        role: "tool",
        toolCallId: "call-1",
        toolName: "test_tool",
        success: true,
        content: [{ type: "text", text: "tool:abc" }],
      },
      finalAssistant,
    ]);
    expect(session.context).toEqual({
      inputTokens: 20,
      outputTokens: 2,
      totalTokens: 22,
    });
    expect(session.usage).toEqual({
      cost: 0.375,
      inputTokens: 30,
      outputTokens: 7,
      totalTokens: 37,
    });
  });

  test.each([
    "",
    " \n\t",
  ])("fails a blank final reply (%j) after a successful tool call", async (text) => {
    const session = createSession();
    const tools = new ToolManager().addTool(
      createTool({
        name: "fixture",
        description: "Returns a verified value.",
        argsSchema: z.object({}),
        execute: async () =>
          Result.Ok({ type: "text", content: "Verified value" }),
      }),
    );
    const { providers, requests } = await createProviderManager([
      [
        {
          type: "message-complete",
          message: assistantMessage("", [
            { callId: "call-1", toolName: "fixture", args: "{}" },
          ]),
          finishReason: "tool_calls",
        },
      ],
      [
        {
          type: "message-complete",
          message: assistantMessage(text),
          finishReason: "stop",
        },
      ],
    ]);

    const events = await collectEvents(
      createAgent(providers, tools).runTurn(
        { session, config },
        userMessage("Find the value"),
      ),
    );

    const error = "The provider returned an empty final reply.";
    expect(events.map(({ type }) => type)).toEqual([
      "tool-call",
      "tool-result",
      "error",
    ]);
    expect(events.at(-1)).toEqual({ type: "error", error });
    expect(requests).toHaveLength(2);
    expect(session.turns[0]).toMatchObject({
      status: "failed",
      error,
      finishReason: "stop",
    });
    expect(session.turns[0]?.messages.at(-2)).toMatchObject({
      role: "tool",
      success: true,
      content: [{ type: "text", text: "Verified value" }],
    });
  });

  test("reports a missing selected model error", async () => {
    const session = createSession();
    const agent = createAgent(new ProviderManager());

    const events = await collectEvents(
      agent.runTurn({ session, config }, userMessage("Hi")),
    );

    expect(events).toEqual([{ type: "error", error: "No model selected" }]);
    expect(session.turns).toEqual([]);
  });

  test("persists provider failures and includes a recovery note in later context", async () => {
    const session = createSession();
    const { providers, requests } = await createProviderManager([
      [{ type: "error", error: "provider down" }],
      [{ type: "message-complete", message: assistantMessage("Recovered") }],
    ]);
    const agent = createAgent(providers);

    const failedEvents = await collectEvents(
      agent.runTurn({ session, config }, userMessage("Do the task")),
    );
    const recoveredEvents = await collectEvents(
      agent.runTurn({ session, config }, userMessage("Try again differently")),
    );

    expect(failedEvents).toEqual([{ type: "error", error: "provider down" }]);
    expect(recoveredEvents).toEqual([{ type: "done" }]);
    expect(session.turns[0]?.status).toBe("failed");
    expect(session.turns[0]?.error).toBe("provider down");
    expect(requests[1]?.messages).toEqual([
      { role: "system", content: "System prompt" },
      userMessage("Do the task"),
      {
        role: "system",
        content:
          "Previous turn status: failed. Do not assume the task completed.",
      },
      userMessage("Try again differently"),
    ]);
  });

  test("persists unexpected provider exceptions", async () => {
    const session = createSession();
    const { providers, requests } = await createThrowingProviderManager();
    const agent = createAgent(providers);

    const events = await collectEvents(
      agent.runTurn({ session, config }, userMessage("Do the task")),
    );

    expect(events).toEqual([{ type: "error", error: "provider exploded" }]);
    expect(requests).toHaveLength(1);
    expect(session.turns[0]?.status).toBe("failed");
    expect(session.turns[0]?.error).toBe("provider exploded");
    expect(session.turns[0]?.messages).toEqual([userMessage("Do the task")]);
  });

  test("persists aborted turns", async () => {
    const session = createSession();
    const { providers, requests } = await createProviderManager([]);
    const agent = createAgent(providers);
    const controller = new AbortController();
    controller.abort();

    const events = await collectEvents(
      agent.runTurn(
        { session, config, signal: controller.signal },
        userMessage("Stop this"),
      ),
    );

    expect(events).toEqual([{ type: "error", error: "Aborted" }]);
    expect(requests).toEqual([]);
    expect(session.turns[0]?.status).toBe("aborted");
    expect(session.turns[0]?.error).toBe("Aborted");
    expect(session.turns[0]?.messages).toEqual([userMessage("Stop this")]);
  });

  test("persists max-iteration turns", async () => {
    const session = createSession();
    const toolCall = {
      callId: "call-1",
      toolName: "missing_tool",
      args: {},
    };
    const { providers } = await createProviderManager([
      [{ type: "message-complete", message: assistantMessage("", [toolCall]) }],
    ]);
    const agent = createAgent(providers);

    const events = await collectEvents(
      agent.runTurn(
        { session, config, maxIterations: 1 },
        userMessage("Use missing tool"),
      ),
    );

    expect(events.at(-1)).toEqual({
      type: "error",
      error: "Agent stopped after 1 iterations",
    });
    expect(session.turns[0]?.status).toBe("max_iterations");
    expect(session.turns[0]?.error).toBe("Agent stopped after 1 iterations");
    expect(session.turns[0]?.messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "call-1",
      toolName: "missing_tool",
      success: false,
      validationHint: "Choose a registered tool.",
      content: [
        {
          type: "text",
          text: "INVALID_ARGS: tool name (Choose a registered tool.)",
        },
      ],
    });
  });
});

test.each([
  false,
  true,
])("gives repeated tool failures a bounded recovery turn (recover: %s)", async (recover) => {
  const session = createSession();
  const toolName = "findElements";
  const search = (id: string, text = "active packet") => ({
    toolName,
    callId: `search-${id}`,
    args: { text },
  });
  const step = (...calls: ReturnType<typeof search>[]): LLMStreamEvent[] => [
    { type: "message-complete", message: assistantMessage("", calls) },
  ];
  const { providers, requests } = await createProviderManager([
    step(search("1"), search("2"), search("3"), search("4")),
    step(search("5"), ...(recover ? [search("field", "Release code")] : [])),
    ...(recover
      ? ([
          [{ type: "message-complete", message: assistantMessage("HRN-042") }],
        ] satisfies LLMStreamEvent[][])
      : [
          step(search("6")),
          (request: ChatRequest) => {
            expect(JSON.stringify(request.messages)).toContain(
              "Previous alternatives did not make progress",
            );
            return step(search("7"));
          },
        ]),
  ]);
  let executions = 0;
  const tools = new ToolManager().addTool(
    createTool({
      name: toolName,
      description: "Search the current page.",
      argsSchema: z.object({ text: z.string() }),
      execute: async (_context, { text }) => {
        executions++;
        if (text === "Release code")
          return Result.Ok({ type: "text", content: "HRN-042" });
        return toolFailure(
          "BROWSER_ERROR",
          "search failed",
          "Try a different read.",
        );
      },
    }),
  );

  const events = await collectEvents(
    createAgent(providers, tools).runTurn(
      { session, config },
      userMessage("Find the active packet"),
    ),
  );

  const error = "RETRY_LIMIT: repeated tool failure";
  expect(executions).toBe(recover ? 3 : 2);
  expect(requests).toHaveLength(recover ? 3 : 4);
  expect(JSON.stringify(requests[1]?.messages)).toContain(
    "correct the arguments using the tool schema and validation feedback",
  );
  if (recover) {
    expect(events.at(-1)).toEqual({ type: "done" });
    return;
  }
  expect(events.at(-1)).toEqual({ type: "error", error });
  expect(session.turns[0]).toMatchObject({ status: "failed", error });
  expect(session.turns[0]?.messages.at(-1)).toEqual({
    role: "tool",
    toolCallId: "search-7",
    toolName,
    success: false,
    content: [
      {
        type: "text",
        text: expect.stringContaining("NO_PROGRESS: repeated tool failure"),
      },
    ],
  });
});

test.each([
  true,
  false,
])("uses validation feedback to correct repeated invalid calls (recover: %s)", async (recover) => {
  const session = createSession();
  const tabId = "tab-aaaaa";
  const toolName = "selectOption";
  const step = (i: number, ...args: unknown[]): LLMStreamEvent[] => [
    {
      type: "message-complete",
      message: assistantMessage(
        "",
        args.map((args, index) => ({
          toolName,
          callId: `select-${i}-${index}`,
          args,
        })),
      ),
    },
  ];
  const { providers, requests } = await createProviderManager([
    step(1, { tabId }),
    // A duplicate already queued in the same response is not a new model attempt.
    step(2, { tabId }, { tabId }),
    step(
      3,
      recover
        ? { tabId, snapshotId: "snapshot", ref: "e7", label: "South Yard" }
        : { tabId, snapshotId: "snapshot" },
    ),
    ...(recover
      ? ([
          [{ type: "message-complete", message: assistantMessage("Done") }],
        ] satisfies LLMStreamEvent[][])
      : [step(4, { tabId }), step(5, { tabId })]),
  ]);
  let executions = 0;
  const tools = new ToolManager().addTool(
    createTool({
      name: toolName,
      description: "Select an option.",
      argsSchema: selectOptionArgsSchema,
      execute: async () => {
        executions++;
        return Result.Ok({ type: "text", content: "Selected South Yard" });
      },
    }),
  );

  const agent = new Agent(providers, tools, new ContextManager(), {
    observationEvidence: () => undefined,
  } as unknown as BrowserService);
  const events = await collectEvents(
    agent.runTurn({ session, config }, userMessage("Select South Yard")),
  );
  expect(JSON.stringify(requests[2]?.messages)).toContain(
    "Provide exactly one of label, value, or index.",
  );
  expect(JSON.stringify(requests[2]?.messages)).toContain(
    "Provide the required fields: snapshotId, ref.",
  );
  expect(requests).toHaveLength(recover ? 4 : 5);
  expect(executions).toBe(recover ? 1 : 0);
  if (recover) {
    expect(events.at(-1)).toEqual({ type: "done" });
  } else {
    expect(events.at(-1)).toEqual({
      type: "error",
      error: "RETRY_LIMIT: selectOption",
    });
  }
});

test.each([
  false,
  true,
])("gives the model a chance to change strategy after repeated reads (recover: %s)", async (recover) => {
  const session = createSession();
  const tabId = "tab-aaaaa";
  const readStep = (i: number): LLMStreamEvent[] => [
    {
      type: "message-complete",
      message: assistantMessage("", [
        {
          toolName: "getTextContent",
          callId: `read-${i}`,
          args: { tabId, snapshotId: "snapshot", ref: "e1" },
        },
      ]),
    },
  ];
  const freshView: LLMStreamEvent[] = [
    {
      type: "message-complete",
      message: assistantMessage("", [
        { toolName: "getAriaSnapshot", callId: "fresh", args: { tabId } },
      ]),
    },
  ];
  const { providers, requests } = await createProviderManager([
    readStep(1),
    readStep(2),
    readStep(3),
    (request) => {
      expect(request.tools?.map(({ name }) => name)).toContain(
        "getTextContent",
      );
      return recover ? freshView : readStep(4);
    },
    ...(recover
      ? [
          (request: ChatRequest): LLMStreamEvent[] => {
            expect(request.tools?.map(({ name }) => name)).toContain(
              "getTextContent",
            );
            expect(JSON.stringify(request.messages)).toContain(
              "Release code: TEST",
            );
            return [
              { type: "message-complete", message: assistantMessage("TEST") },
            ];
          },
        ]
      : [readStep(5), readStep(6)]),
  ]);
  const tools = new ToolManager()
    .addTool(
      createTool({
        name: "getTextContent",
        description: "Read visible text.",
        argsSchema: z.object({
          tabId: z.string(),
          snapshotId: z.string(),
          ref: z.string(),
        }),
        execute: async () =>
          Result.Ok({ type: "text", content: "Active packet" }),
      }),
    )
    .addTool(
      createTool({
        name: "getAriaSnapshot",
        description: "Observe the page.",
        argsSchema: z.object({ tabId: z.string() }),
        execute: async (context) => {
          context.reportBrowserEvidence?.({
            purpose: "snapshot",
            tabId,
            revision: 1,
            snapshotId: "snapshot",
            generation: "fresh",
            wholePage: true,
            documentUrl: "https://example.test/",
          });
          return Result.Ok({ type: "text", content: "Release code: TEST" });
        },
      }),
    );
  const agent = new Agent(providers, tools, new ContextManager(), {
    observationEvidence: () => ({ snapshotId: "snapshot", revision: 1 }),
  } as unknown as BrowserService);
  const events = await collectEvents(
    agent.runTurn({ session, config }, userMessage("Find the active packet")),
  );
  if (recover) {
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(session.turns[0]?.status).toBe("completed");
    expect(session.turns[0]?.messages.at(-2)).toMatchObject({
      role: "tool",
      toolCallId: "fresh",
      success: true,
    });
  } else {
    expect(events.at(-1)).toEqual({
      type: "error",
      error: expect.stringContaining("NO_PROGRESS_LIMIT: getTextContent"),
    });
    expect(session.turns[0]?.status).toBe("failed");
  }
  expect(requests).toHaveLength(recover ? 5 : 6);
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

test.each([
  false,
  true,
])("invoice revisits lead to the untried policy branch (new vendor facts: %s)", async (newFacts) => {
  const visits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      visits.push(path);
      const body =
        path === "/vendor"
          ? `<a href="/invoice">Return to invoice</a>${
              newFacts &&
              visits.filter((visit) => visit === "/vendor").length === 2
                ? "<p>Vendor approval exception: dual review</p>"
                : ""
            }`
          : path === "/policy"
            ? "<p>Policy requires manager approval.</p>"
            : '<a href="/vendor">Vendor profile</a><a href="/policy?internal=private">Review policy</a>';
      if (path === "/policy" || path === "/invoice" || path === "/vendor")
        return new Response(`<main><h1>Account workspace</h1>${body}</main>`, {
          headers: { "Content-Type": "text/html" },
        });
      return new Response(null, { status: 404 });
    },
  });
  const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
  const runtime = new BrowserRuntime({
    headless: true,
    executablePath:
      PLAYWRIGHT_CHROMIUM_EXECUTABLE || Bun.which("chromium") || undefined,
  });
  const browser = new BrowserService(runtime);
  const session = createSession({ id: crypto.randomUUID() });
  const invoiceUrl = new URL("/invoice", server.url).href;
  const localConfig = {
    ...config,
    preferences: { ...config.preferences, allowedUrls: [invoiceUrl] },
  };
  try {
    const tabId = value(
      await browser.createTab(
        { sessionId: session.id, config: localConfig },
        invoiceUrl,
      ),
    );
    const call = (
      toolName: string,
      callId: string,
      args: unknown,
    ): LLMStreamEvent[] => [
      {
        type: "message-complete",
        message: assistantMessage("", [{ toolName, callId, args }]),
      },
    ];
    const snapshot = (i: number) =>
      call("getAriaSnapshot", `view-${i}`, { tabId });
    const cycleWarning = "same navigation cycle returned without new facts";
    const follow = (i: number, label: string) => (request: ChatRequest) => {
      const messages = JSON.stringify(request.messages);
      expect(messages.includes(cycleWarning)).toBe(i === 4 && !newFacts);
      if (i === 4 && !newFacts) {
        const branches = projectedBrowserData(
          request,
          "Navigation recovery — tried links and untried current link labels",
        );
        expect(branches.join("\n")).toContain(
          '"tried":["Vendor profile"],"alternatives":["Review policy"]',
        );
        expect(branches.join("\n")).not.toContain("internal=private");
      }
      if (i === 4 && newFacts)
        expect(messages).toContain("Vendor approval exception: dual review");
      const view = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === `view-${i}`,
      );
      const part = view?.role === "tool" ? view.content[0] : undefined;
      if (part?.type !== "text")
        throw new Error("Missing current invoice replay snapshot");
      const [header, ...entries] = part.text
        .split("\n")
        .map((line) => JSON.parse(line));
      const entry = entries.find(
        (item) => item.role === "link" && item.name === label,
      );
      return call("click", `link-${i}`, {
        tabId,
        snapshotId: header.snapshotId,
        ref: entry.ref,
      });
    };
    const { providers } = await createProviderManager([
      snapshot(0),
      follow(0, "Vendor profile"),
      snapshot(1),
      follow(1, "Return to invoice"),
      snapshot(2),
      follow(2, "Vendor profile"),
      snapshot(3),
      follow(3, "Return to invoice"),
      (request) => {
        expect(JSON.stringify(request.messages).includes(cycleWarning)).toBe(
          !newFacts,
        );
        return snapshot(4);
      },
      follow(4, "Review policy"),
      snapshot(5),
      (request) => {
        expect(JSON.stringify(request.messages)).toContain(
          "Policy requires manager approval.",
        );
        expect(JSON.stringify(request.messages)).not.toContain(cycleWarning);
        return [
          {
            type: "message-complete",
            message: assistantMessage("Manager approval is required."),
          },
        ];
      },
    ]);
    const events = await collectEvents(
      new Agent(
        providers,
        createBrowserToolManager(),
        new ContextManager(),
        browser,
      ).runTurn(
        { session, config: localConfig },
        userMessage("Check the invoice approval policy."),
      ),
    );
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(visits).toEqual([
      "/invoice",
      "/vendor",
      "/invoice",
      "/vendor",
      "/invoice",
      "/policy",
    ]);
  } finally {
    const context = await runtime.ensureContext();
    if (context.ok) await context.value.browser()?.close();
    server.stop(true);
  }
}, 15_000);

test("search recovery leaves a wrong branch, remembers the visit, and reaches the active packet through links", async () => {
  const pages: Record<string, string> = {
    "/": `<main><h1>Benchmark Preview</h1><p>The code is in the active release packet, not the archive.</p>
      <a href="/workspace">Operations workspace</a><a href="/archive">Archive index</a></main>`,
    "/workspace": `<main><h1>Operations Workspace</h1><p>Choose the division queue that owns Project Heron.</p>
      <a href="/digest">Coastal Systems: Project Ibis summary</a>
      <a href="/queue">Coastal Systems: active release queue</a></main>`,
    "/digest": `<main><h1>Cross-Project Status Digest</h1><p>This is not a release packet.</p>
      <a href="/workspace">Back to workspace</a></main>`,
    "/queue": `<main><h1>Coastal Systems Queue</h1><a href="/releases">Project Heron - release packets</a></main>`,
    "/releases": `<main><h1>Release Packets for Project Heron</h1><a href="/packet">Heron active packet</a></main>`,
    "/packet":
      "<main><h1>Active release packet: Project Heron</h1><p>Release code: HRN-042</p></main>",
  };
  const visits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      const page = pages[path];
      if (page) visits.push(path);
      return new Response(page ?? "", {
        status: page ? 200 : 404,
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
  const runtime = new BrowserRuntime({
    headless: true,
    executablePath:
      PLAYWRIGHT_CHROMIUM_EXECUTABLE || Bun.which("chromium") || undefined,
  });
  const browser = new BrowserService(runtime);
  const url = server.url.href;
  const localConfig = {
    ...config,
    preferences: {
      ...config.preferences,
      allowedUrls: Object.keys(pages).map((path) => new URL(path, url).href),
    },
  };
  const goal =
    "Find the release code for Project Heron. Reply with only the code.";
  const step = (
    toolName: string,
    callId: string,
    args: Record<string, string>,
  ): LLMStreamEvent[] => [
    {
      type: "message-complete",
      message: assistantMessage("", [{ toolName, callId, args }]),
    },
  ];
  const click = (
    request: ChatRequest,
    callId: string,
    label: string,
    before?: NonNullable<AssistantMessage["toolCalls"]>[number],
  ) => {
    for (const message of request.messages) {
      if (message.role !== "tool" || message.toolName !== "getAriaSnapshot")
        continue;
      const part = message.content[0];
      if (part?.type !== "text" || !part.text.includes(label)) continue;
      const [header, ...lines] = part.text
        .split("\n")
        .map((line) => JSON.parse(line));
      const link = lines.find(
        (line) => line.role === "link" && line.name === label,
      );
      if (link) {
        return [
          {
            type: "message-complete",
            message: assistantMessage("", [
              ...(before ? [before] : []),
              {
                toolName: "click",
                callId,
                args: {
                  tabId: header.tabId,
                  snapshotId: header.snapshotId,
                  ref: link.ref,
                },
              },
            ]),
          },
        ] satisfies LLMStreamEvent[];
      }
    }
    throw new Error(`The current snapshot did not include ${label}`);
  };

  try {
    for (const repeatDuringRecovery of [false, true]) {
      visits.length = 0;
      const session = createSession({ id: crypto.randomUUID() });
      const tabId = value(
        await browser.createTab(
          { sessionId: session.id, config: localConfig },
          url,
        ),
      );
      const search = (id: string) =>
        step("findElements", id, { tabId, text: "Project Heron" });
      const { providers, requests } = await createProviderManager([
        step("getAriaSnapshot", "entry", { tabId }),
        (request) => click(request, "workspace", "Operations workspace"),
        step("getAriaSnapshot", "workspace-view", { tabId }),
        (request) =>
          click(request, "digest", "Coastal Systems: Project Ibis summary"),
        step("getAriaSnapshot", "digest-view", { tabId }),
        (request) => {
          const snapshot = request.messages.find(
            (message) =>
              message.role === "tool" && message.toolCallId === "digest-view",
          );
          const part =
            snapshot?.role === "tool" ? snapshot.content[0] : undefined;
          if (part?.type !== "text") throw new Error("Missing digest snapshot");
          const { snapshotId } = JSON.parse(part.text.split("\n")[0] ?? "");
          return step("findElements", "search-1", {
            tabId,
            snapshotId,
            text: "  PROJECT   HERON ",
          });
        },
        search("search-2"),
        (request) => {
          expect(request.tools?.map(({ name }) => name)).toContain(
            "findElements",
          );
          expect(request.tools?.map(({ name }) => name)).toContain(
            "getAriaSnapshot",
          );
          expect(JSON.stringify(request.messages)).toContain(goal);
          expect(JSON.stringify(request.messages)).toContain(
            "Use the current whole-page snapshot to follow a known authorized link",
          );
          return repeatDuringRecovery
            ? search("blocked-search")
            : click(request, "back", "Back to workspace", {
                toolName: "findElements",
                callId: "duplicate-before-link",
                args: { tabId, text: " PROJECT   HERON " },
              });
        },
        ...(repeatDuringRecovery
          ? [search("blocked-again"), search("blocked-after-exhaustion")]
          : []),
        step("getAriaSnapshot", "workspace-return-view", { tabId }),
        (request) => {
          expect(request.tools?.map(({ name }) => name)).toContain(
            "findElements",
          );
          expect(
            projectedBrowserData(
              request,
              "Previously observed link destinations",
            ).join("\n"),
          ).toContain(
            '"label":"Coastal Systems: Project Ibis summary","destinationHeading":"Cross-Project Status Digest"',
          );
          return click(
            request,
            "queue",
            "Coastal Systems: active release queue",
          );
        },
        step("getAriaSnapshot", "queue-view", { tabId }),
        (request) =>
          click(request, "releases", "Project Heron - release packets"),
        step("getAriaSnapshot", "releases-view", { tabId }),
        (request) => click(request, "packet", "Heron active packet"),
        step("getAriaSnapshot", "packet-view", { tabId }),
        (request) => {
          expect(JSON.stringify(request.messages)).toContain(
            "Release code: HRN-042",
          );
          return [
            { type: "message-complete", message: assistantMessage("HRN-042") },
          ];
        },
      ]);
      const events = await collectEvents(
        new Agent(
          providers,
          createBrowserToolManager(),
          new ContextManager({ optionalTextBytes: 2200 }),
          browser,
        ).runTurn({ session, config: localConfig }, userMessage(goal)),
      );
      const turn = session.turns[0];
      if (repeatDuringRecovery) {
        expect(turn.error).toContain("NO_PROGRESS_LIMIT: findElements");
        expect(turn.status).toBe("failed");
        expect(visits).toEqual(["/", "/workspace", "/digest"]);
        expect(requests).toHaveLength(10);
        continue;
      }
      expect(events.at(-1)).toEqual({ type: "done" });
      expect(
        turn.messages.find(
          (message) =>
            message.role === "tool" &&
            message.toolCallId === "duplicate-before-link",
        ),
      ).toMatchObject({ success: false });
      expect(turn.messages.at(-1)).toEqual(assistantMessage("HRN-042"));
      expect(turn.checkpoint?.pending).toEqual([]);
      expect(turn.checkpoint?.facts.map(({ action }) => action)).toEqual([
        "click",
        "click",
        "click",
        "click",
        "click",
        "click",
      ]);
      expect(visits).toEqual([
        "/",
        "/workspace",
        "/digest",
        "/workspace",
        "/queue",
        "/releases",
        "/packet",
      ]);
    }
  } finally {
    const context = await runtime.ensureContext();
    if (context.ok) await context.value.browser()?.close();
    server.stop(true);
  }
}, 15_000);

test.each([
  { refinement: "harbor inspection window", completes: true },
  { refinement: "incident appendix", completes: false },
  { refinement: "missing field", completes: false },
])("recovers a truncated appendix search with $refinement", async ({
  refinement,
  completes,
}) => {
  const fields = [
    ["harbor inspection window", "Tuesday 09:30 UTC"],
    ["sensor threshold", "18.7 psi"],
    ["backup operator", "Mira Sol"],
  ] as const;
  const filler =
    "<p>This note is not part of the active incident appendix.</p>";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<main><h1>District Operations Brief</h1>${filler.repeat(115)}
          <section><h2>Active Incident Appendix - Appendix K-7</h2>
            ${fields.map(([label, value]) => `<p>The ${label} is <strong>${value}</strong>.</p>`).join("")}
          </section></main>`,
        { headers: { "Content-Type": "text/html" } },
      ),
  });
  const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
  const runtime = new BrowserRuntime({
    headless: true,
    executablePath:
      PLAYWRIGHT_CHROMIUM_EXECUTABLE || Bun.which("chromium") || undefined,
  });
  const browser = new BrowserService(runtime);
  const session = createSession({ id: crypto.randomUUID() });
  const localConfig = {
    ...config,
    preferences: { ...config.preferences, allowedUrls: [server.url.href] },
  };

  try {
    const tabId = value(
      await browser.createTab(
        { sessionId: session.id, config: localConfig },
        server.url.href,
      ),
    );
    const calls = (
      ...toolCalls: NonNullable<AssistantMessage["toolCalls"]>
    ): LLMStreamEvent[] => [
      { type: "message-complete", message: assistantMessage("", toolCalls) },
    ];
    const text = (request: ChatRequest, id: string) => {
      const message = request.messages.find(
        (message) => message.role === "tool" && message.toolCallId === id,
      );
      const part = message?.role === "tool" ? message.content[0] : undefined;
      if (part?.type !== "text") throw new Error(`Missing tool result: ${id}`);
      return part.text;
    };
    const searchData = (request: ChatRequest) =>
      request.messages.flatMap((message) =>
        message.role === "tool" && message.toolName === "findElements"
          ? message.content.flatMap((part) =>
              part.type === "text" ? [part.text] : [],
            )
          : [],
      );
    const search = (callId: string, text: string, snapshotId?: string) => ({
      callId,
      toolName: "findElements",
      args: { tabId, text, ...(snapshotId ? { snapshotId } : {}) },
    });
    let snapshotId: string;
    const expected = fields.map(([, value]) => value).join("\n");
    const { providers, requests } = await createProviderManager([
      calls({
        callId: "overview",
        toolName: "getAriaSnapshot",
        args: { tabId },
      }),
      (request) => {
        const overview = text(request, "overview");
        const header = JSON.parse(overview.split("\n")[0] ?? "");
        expect(header.truncated).toBe(true);
        expect(overview).not.toContain("harbor inspection window");
        snapshotId = header.snapshotId;
        return calls(search("broad", "Appendix", snapshotId));
      },
      (request) => {
        expect(
          searchData(request).some((data) => data.includes('"truncated":true')),
        ).toBe(true);
        return calls({
          callId: "links",
          toolName: "findElements",
          args: { tabId, role: "link" },
        });
      },
      (request) => {
        expect(JSON.stringify(request.messages)).toContain("NO_MATCH");
        return calls(search("repeat", " APPENDIX "));
      },
      (request) => {
        expect(JSON.stringify(request.messages)).toContain("NO_PROGRESS:");
        return calls(
          search("too-broad", "Append", snapshotId),
          search("refinement", refinement, snapshotId),
          ...(completes
            ? fields
                .slice(1)
                .map(([label], index) =>
                  search(`field-${index + 1}`, label, snapshotId),
                )
            : []),
        );
      },
      ...(!completes
        ? [
            calls(search("blocked-repeat", "Appendix")),
            calls(search("blocked-exhausted", "Appendix")),
          ]
        : []),
      (request) =>
        calls(
          ...fields.map((_, index) => {
            const id = index === 0 ? "refinement" : `field-${index}`;
            const [header, match] = text(request, id)
              .split("\n")
              .map((line) => JSON.parse(line));
            expect(header).toMatchObject({
              snapshotId,
              status: "MATCH",
              generation: "cached",
            });
            return {
              callId: `read-${index}`,
              toolName: "getTextContent",
              args: { tabId, snapshotId, ref: match.ref },
            };
          }),
        ),
      (request) => {
        for (const [label, value] of fields) {
          expect(JSON.stringify(request.messages)).toContain(
            `The ${label} is ${value}`,
          );
        }
        return [
          { type: "message-complete", message: assistantMessage(expected) },
        ];
      },
    ]);
    await collectEvents(
      new Agent(
        providers,
        createBrowserToolManager(),
        new ContextManager(),
        browser,
      ).runTurn(
        { session, config: localConfig },
        userMessage("Read the three active appendix values."),
      ),
    );
    const turn = session.turns[0];
    expect(
      turn.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "too-broad",
      ),
    ).toMatchObject({ success: true });
    if (!completes) {
      expect(turn.status).toBe("failed");
      expect(turn.error).toContain("NO_PROGRESS_LIMIT");
      expect(requests).toHaveLength(7);
      return;
    }
    expect(turn.error).toBeUndefined();
    expect(turn.status).toBe("completed");
    expect(turn.messages.at(-1)).toEqual(assistantMessage(expected));
  } finally {
    const context = await runtime.ensureContext();
    if (context.ok) await context.value.browser()?.close();
    server.stop(true);
  }
}, 15_000);

test("scripted vendor → invoice → policy replay retains exact facts under a tight request budget", async () => {
  const pages: Record<string, string> = {
    "/vendor": `<h1>Vendor profile</h1>
      <dl>
        <dt>Active vendor id</dt><dd>VEN-42</dd>
        <dt>Payment status</dt><dd>Active and eligible</dd>
        <dt>Default department</dt><dd>Accounts Payable</dd>
        <dt>Current approver</dt><dd>Riley Chen</dd>
      </dl>
      <p>Archived invoice records are not part of this reconciliation.</p>
      <p hidden>hidden-secret</p><div contenteditable><p>editable-secret</p></div>
      <form><p>inside-form</p><input value="form-secret"></form>
      <a href="/invoice">Invoice detail</a>`,
    "/invoice": `<h1>Invoice detail</h1><table><tbody>
      <tr><th>Exception status</th><td>Purchase order mismatch</td></tr>
      </tbody></table><a href="/policy">Read the policy</a>`,
    "/policy": `<h1>Policy</h1><p>Escalate a mismatch to the designated approver.</p>`,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      new Response(pages[new URL(request.url).pathname], {
        headers: { "Content-Type": "text/html" },
      }),
  });
  const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
  const runtime = new BrowserRuntime({
    headless: true,
    executablePath:
      PLAYWRIGHT_CHROMIUM_EXECUTABLE || Bun.which("chromium") || undefined,
  });
  const browser = new BrowserService(runtime);
  const session = createSession();
  const localConfig = {
    ...config,
    preferences: {
      ...config.preferences,
      allowedUrls: [new URL("/vendor", server.url).href],
    },
  };
  try {
    const tabId = value(
      await browser.createTab(
        { sessionId: session.id, config: localConfig },
        new URL("/vendor", server.url).href,
      ),
    );
    const step = (
      toolName: string,
      callId: string,
      args: object = { tabId },
    ): LLMStreamEvent[] => [
      {
        type: "message-complete",
        message: assistantMessage("", [{ toolName, callId, args }]),
      },
    ];
    const expired: string[] = [];
    const select = (request: ChatRequest, id: string, role: string) => {
      const view = request.messages.find(
        (message) => message.role === "tool" && message.toolCallId === id,
      );
      const text = view?.role === "tool" ? view.content[0] : undefined;
      if (text?.type !== "text") throw new Error(`Missing view: ${id}`);
      const [{ snapshotId }, ...entries] = text.text
        .split("\n")
        .map((line) => JSON.parse(line));
      const ref = entries.find((entry) => entry.role === role)?.ref;
      expect(typeof ref).toBe("string");
      expired.push(snapshotId);
      return { tabId, snapshotId, ref };
    };
    const budget = 3000;
    const { providers, requests } = await createProviderManager([
      step("getAriaSnapshot", "vendor"),
      (request) => {
        expect(JSON.stringify(request.messages)).toContain("Riley Chen");
        return step("click", "open-invoice", select(request, "vendor", "link"));
      },
      step("getAriaSnapshot", "invoice"),
      (request) =>
        step("click", "open-policy", select(request, "invoice", "link")),
      step("getAriaSnapshot", "policy"),
      (request) =>
        step(
          "getTextContent",
          "read-policy",
          select(request, "policy", "paragraph"),
        ),
      step("getAriaSnapshot", "policy-refresh"),
      (request) => {
        const serialized = JSON.stringify(request.messages);
        for (const fact of [
          "Active vendor id",
          "VEN-42",
          "Current approver",
          "Riley Chen",
          "Exception status",
          "Purchase order mismatch",
          "Escalate a mismatch to the designated approver.",
        ])
          expect(serialized).toContain(fact);
        for (const value of [
          ...expired,
          "hidden-secret",
          "editable-secret",
          "inside-form",
          "form-secret",
          server.url.origin,
        ])
          expect(serialized).not.toContain(value);
        return [
          { type: "message-complete", message: assistantMessage("Done") },
        ];
      },
    ]);
    const events = await collectEvents(
      new Agent(
        providers,
        createBrowserToolManager(),
        new ContextManager({ requestBytes: budget }),
        browser,
      ).runTurn(
        { session, config: localConfig, maxIterations: 10 },
        userMessage("Read the vendor, invoice, and policy."),
      ),
    );
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(requests).toHaveLength(8);
    for (const request of requests)
      expect(
        Buffer.byteLength(JSON.stringify(request.messages)),
      ).toBeLessThanOrEqual(budget);
    expect(JSON.stringify(events)).not.toContain('"source":');
    expect(JSON.stringify(session.turns[0].messages)).not.toContain(
      "Historical browser data",
    );
  } finally {
    const context = await runtime.ensureContext();
    if (context.ok) await context.value.browser()?.close();
    server.stop(true);
  }
}, 15_000);

test.each([
  false,
  true,
])("request-limit retry uses only accepted, still-current verification evidence (invalidated: %s)", async (invalidated) => {
  const tabId = "tab-aaaaa";
  let revision = 0;
  let attempts = 0;
  const tools = new ToolManager()
    .addTool(
      createTool({
        name: "click",
        description: "Fixture",
        argsSchema: z.object({ tabId: z.string() }),
        execute: async () => {
          attempts++;
          return toolFailure("ACTION_UNCERTAIN", "click", "Observe first.");
        },
      }),
    )
    .addTool(
      createTool({
        name: "getAriaSnapshot",
        description: "Fixture",
        argsSchema: z.object({ tabId: z.string() }),
        execute: async (context) => {
          revision++;
          context.reportBrowserEvidence?.({
            purpose: "snapshot",
            generation: "fresh",
            wholePage: true,
            tabId,
            snapshotId: "fresh",
            revision,
            documentUrl: "https://example.test/",
          });
          return Result.Ok({ type: "text", content: "Recovery evidence" });
        },
      }),
    );
  const browser = {
    observationEvidence: () => ({
      revision,
      snapshotId: revision ? "fresh" : undefined,
    }),
  } as unknown as BrowserService;
  const call = (toolName: string, callId: string): LLMStreamEvent[] => [
    {
      type: "message-complete",
      message: assistantMessage("", [{ toolName, callId, args: { tabId } }]),
    },
  ];
  const limited: LLMStreamEvent[] = [
    {
      type: "error",
      error: "limit",
      details: { kind: "request-limit", status: 413 },
    },
  ];
  const { providers, requests } = await createProviderManager([
    call("click", "attempt"),
    call("getAriaSnapshot", "verify"),
    () => {
      if (invalidated) revision++;
      return limited;
    },
    call("click", "premature"),
    limited,
    limited,
  ]);
  const session = createSession();
  const user: UserMessage = {
    role: "user",
    content: [
      { type: "text", text: "Do the task" },
      { type: "image", imageUrl: "data:image/png;base64,aW1hZ2U=" },
    ],
  };
  const events = await collectEvents(
    new Agent(providers, tools, new ContextManager(), browser).runTurn(
      { session, config },
      user,
    ),
  );
  expect(JSON.stringify(requests[2].messages)).toContain("Recovery evidence");
  expect(requests[3].messages[0]).toEqual({
    role: "system",
    content: session.systemPrompt,
  });
  expect(requests[3].messages).toContain(user);
  const retry = JSON.stringify(requests[3].messages);
  expect(retry).toContain("needs verification");
  expect(retry).not.toContain("Recent browser outcome");
  if (invalidated) {
    expect(retry).not.toContain("Recovery evidence");
    expect(JSON.stringify(requests[4].messages)).toContain("VERIFY_REQUIRED");
  } else expect(retry).toContain("Recovery evidence");
  expect(attempts).toBe(invalidated ? 1 : 2);
  expect(events.at(-1)).toMatchObject({
    type: "error",
    error: expect.stringContaining(
      "required recovery and verification context",
    ),
  });
});

test("saved checkpoints survive restart without repeating verified work or retrying uncertainty before observation", async () => {
  let commits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const committed = new URL(request.url).pathname === "/commit";
      if (committed) commits++;
      return new Response(
        committed ? "<h1>Commit confirmed</h1>" : "<h1>Start</h1>",
        {
          headers: { "Content-Type": "text/html" },
        },
      );
    },
  });
  const directory = await mkdtemp(join(tmpdir(), "agent-checkpoint-"));
  const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
  const runtime = new BrowserRuntime({
    headless: true,
    executablePath:
      PLAYWRIGHT_CHROMIUM_EXECUTABLE || Bun.which("chromium") || undefined,
  });
  const localConfig = {
    ...config,
    preferences: {
      ...config.preferences,
      allowedUrls: [
        new URL("/", server.url).href,
        new URL("/commit", server.url).href,
      ],
    },
  };
  let simulateUncertain = false;
  class FixtureBrowser extends BrowserService {
    override async navigateTab(
      ...args: Parameters<BrowserService["navigateTab"]>
    ) {
      const result = await super.navigateTab(...args);
      if (simulateUncertain && result.ok) {
        simulateUncertain = false;
        return toolFailure(
          "ACTION_UNCERTAIN",
          "fixture",
          "Observe before retrying.",
        );
      }
      return result;
    }
  }
  const browser = new FixtureBrowser(runtime);
  try {
    for (const uncertain of [false, true]) {
      simulateUncertain = uncertain;
      const startCount = commits;
      const session = createSession({ id: crypto.randomUUID() });
      const tabId = value(
        await browser.createTab(
          { sessionId: session.id, config: localConfig },
          localConfig.preferences.allowedUrls[0],
        ),
      );
      const tool = (
        toolName: string,
        callId: string,
        args: Record<string, string> = {},
      ): LLMStreamEvent[] => [
        {
          type: "message-complete",
          message: assistantMessage("", [
            { toolName, callId, args: { tabId, ...args } },
          ]),
        },
      ];
      const navigate = (id: string) =>
        tool("navigate", id, { url: localConfig.preferences.allowedUrls[1] });
      const observe = (id: string) => tool("getAriaSnapshot", id);
      const done: LLMStreamEvent[] = [
        { type: "message-complete", message: assistantMessage("Done") },
      ];
      const initial = await createProviderManager(
        uncertain
          ? [navigate("commit"), done]
          : [navigate("commit"), observe("verify"), done],
      );
      const newAgent = (providers: ProviderManager) =>
        new Agent(
          providers,
          createBrowserToolManager(),
          new ContextManager(),
          browser,
        );
      await collectEvents(
        newAgent(initial.providers).runTurn(
          { session, config: localConfig },
          userMessage("Commit once."),
        ),
      );
      expect(commits).toBe(startCount + 1);
      const checkpoint = session.turns[0].checkpoint;
      expect(checkpoint?.facts).toHaveLength(uncertain ? 0 : 1);
      expect(checkpoint?.pending).toHaveLength(uncertain ? 1 : 0);
      expect(JSON.stringify(checkpoint)).not.toContain(server.url.origin);
      expect(JSON.stringify(session.turns[0].messages)).not.toContain(
        "documentUrl",
      );
      value(await new JsonSessionStore(directory).saveSession(session));

      // Recreate the agent and reopen the session store. The browser remains
      // available so the uncertain commit can be inspected without revisiting it.
      const saved = value(
        await new JsonSessionStore(directory).getSession(session.id),
      );
      if (!saved) throw new Error("Session did not persist");
      expect(saved.turns[0]).toEqual(session.turns[0]);
      const resumed = await createProviderManager(
        uncertain
          ? [
              navigate("attempted-retry"),
              observe("recheck"),
              (request) =>
                JSON.stringify(request.messages).includes("Commit confirmed")
                  ? done
                  : navigate("repeat-without-confirmation"),
            ]
          : [
              (request) =>
                JSON.stringify(request.messages).includes(
                  "destination-observed",
                )
                  ? done
                  : navigate("repeat-without-checkpoint"),
            ],
      );
      await collectEvents(
        newAgent(resumed.providers).runTurn(
          { session: saved, config: localConfig },
          userMessage("Continue"),
        ),
      );
      const firstRequest = JSON.stringify(resumed.requests[0]?.messages);
      if (uncertain) {
        expect(firstRequest).not.toContain("Commit confirmed");
        expect(firstRequest).toContain('\\"outcome\\":\\"uncertain\\"');
        expect(JSON.stringify(resumed.requests[1]?.messages)).toContain(
          "VERIFY_REQUIRED",
        );
        expect(JSON.stringify(resumed.requests[2]?.messages)).toContain(
          "Commit confirmed",
        );
      } else {
        expect(firstRequest).toContain("destination-observed");
        expect(firstRequest).toContain("Commit confirmed");
        expect(firstRequest).toContain("not current verification");
      }
      expect(commits).toBe(startCount + 1);

      const correction = await createProviderManager([done]);
      await collectEvents(
        newAgent(correction.providers).runTurn(
          { session: saved, config: localConfig },
          userMessage("Actually, do something different."),
        ),
      );
      expect(JSON.stringify(correction.requests[0]?.messages)).not.toContain(
        "Prior browser progress",
      );
      expect(saved.turns.at(-1)?.checkpoint).toBeUndefined();
    }
  } finally {
    const context = await runtime.ensureContext();
    if (context.ok) await context.value.browser()?.close();
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
