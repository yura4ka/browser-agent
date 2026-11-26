import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import z from "zod";
import type { UserConfig } from "@/core/config";
import type { AssistantMessage, UserMessage } from "@/core/messages";
import { Result } from "@/core/Result";
import { type AgentSession, EMPTY_AGENT_USAGE } from "@/core/session";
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
import { createTool } from "@/tools/tools/createTool";
import { Agent } from "./agent";
import { ContextManager } from "./ContextManager";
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
      [{ type: "message-complete", message: firstAssistant }],
      [
        { type: "text-delta", text: "Done" },
        { type: "message-complete", message: finalAssistant },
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
])("gives the model a chance to change strategy after repeated reads (recover: %s)", async (recover) => {
  const session = createSession();
  const readStep = (i: number, ref = "e1"): LLMStreamEvent[] => [
    {
      type: "message-complete",
      message: assistantMessage("", [
        {
          toolName: "getTextContent",
          callId: `read-${i}`,
          args: { tabId: "tab", snapshotId: "snapshot", ref },
        },
      ]),
    },
  ];
  const { providers, requests } = await createProviderManager([
    readStep(1),
    readStep(2),
    readStep(3),
    (request) => {
      expect(JSON.stringify(request.messages)).toContain(
        "Reading a link returns only its label.",
      );
      return readStep(4, recover ? "e2" : "e1");
    },
    recover
      ? [{ type: "message-complete", message: assistantMessage("Done") }]
      : readStep(5),
  ]);
  const tools = new ToolManager().addTool(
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
      toolCallId: "read-4",
      success: true,
    });
  } else {
    expect(events.at(-1)).toEqual({
      type: "error",
      error:
        "NO_PROGRESS_LIMIT: getTextContent keeps returning the same result for the same element",
    });
    expect(session.turns[0]?.status).toBe("failed");
  }
  expect(requests).toHaveLength(5);
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

test("retries a provider request limit without optional history or recovery permission", async () => {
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
    limited,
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
  expect(requests[3].messages).toEqual([
    { role: "system", content: session.systemPrompt },
    user,
  ]);
  expect(JSON.stringify(requests[4].messages)).toContain("VERIFY_REQUIRED");
  expect(requests[5].messages).toEqual(requests[3].messages);
  expect(attempts).toBe(1);
  expect(events.at(-1)).toMatchObject({
    type: "error",
    error: expect.stringContaining("including attachments"),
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
      expect(firstRequest).not.toContain("Commit confirmed");
      if (uncertain) {
        expect(firstRequest).toContain('\\"outcome\\":\\"uncertain\\"');
        expect(JSON.stringify(resumed.requests[1]?.messages)).toContain(
          "VERIFY_REQUIRED",
        );
        expect(JSON.stringify(resumed.requests[2]?.messages)).toContain(
          "Commit confirmed",
        );
      } else {
        expect(firstRequest).toContain("destination-observed");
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
