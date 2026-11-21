import { expect, test } from "bun:test";
import type {
  CanonicalMessage,
  ToolResultMessage,
  UserMessage,
} from "@/core/messages";
import { EMPTY_AGENT_USAGE } from "@/core/session";
import { buildResponsesRequest } from "@/providers/ChatGPTPlan/ChatGPTPlanMessageBuilder";
import { OpenRouterTransport } from "@/providers/OpenRouter/OpenRouterTransport";
import type {
  BrowserEvidence,
  ObservationState,
} from "@/services/browser/evidence";
import { ContextManager } from "./ContextManager";

const active = "tab-aaaaa";
const other = "tab-bbbbb";
const attachment = "data:image/png;base64,dGVzdA==";
const screenshot = "data:image/jpeg;base64,aW1hZ2U=";
const message: UserMessage = {
  role: "user",
  content: [
    { type: "text", text: "Original request with constraints" },
    { type: "image", imageUrl: attachment },
  ],
};
const session = {
  id: "session",
  title: "Test",
  systemPrompt: "Saved instructions",
  selectedModel: { providerId: "test", modelId: "test" },
  usage: EMPTY_AGENT_USAGE,
  turns: [],
};

function result(
  callId: string,
  toolName: string,
  text: string,
  success = true,
): ToolResultMessage {
  return {
    role: "tool",
    toolCallId: callId,
    toolName,
    success,
    content: [{ type: "text", text }],
  };
}

function batch(...results: ToolResultMessage[]): CanonicalMessage[] {
  return [
    {
      role: "assistant",
      content: [],
      toolCalls: results.map((item) => ({
        toolName: item.toolName,
        callId: item.toolCallId,
        args: {
          tabId: active,
          snapshotId: "private-snapshot",
          ref: "private-ref",
          text: "private-value",
        },
      })),
    },
    ...results.toReversed(),
  ];
}

function snapshot(
  tabId: string,
  snapshotId: string,
  revision: number,
  generation: "fresh" | "cached" = "fresh",
): BrowserEvidence {
  return {
    purpose: "snapshot",
    tabId,
    snapshotId,
    revision,
    generation,
    wholePage: true,
    documentUrl: "https://private.test/",
  };
}

function project(
  turnMessages: CanonicalMessage[],
  evidence: ReadonlyMap<ToolResultMessage, BrowserEvidence>,
  state: ReadonlyMap<string, ObservationState>,
  limits?: ConstructorParameters<typeof ContextManager>[0],
) {
  return new ContextManager(limits).buildContext({
    session,
    newMessage: message,
    turnMessages,
    evidence,
    lookup: (id) => state.get(id),
    activeTab: active,
  });
}

test("projection plateaus, prioritizes active observations, and leaves the transcript intact", () => {
  const state = new Map<string, ObservationState>([
    [active, { revision: 2, snapshotId: "new" }],
    [other, { revision: 1, snapshotId: "other" }],
  ]);
  const evidence = new Map<ToolResultMessage, BrowserEvidence>();
  const stale = result("stale", "getAriaSnapshot", "superseded");
  const current = result(
    "active",
    "getAriaSnapshot",
    `latest verification ${"✓".repeat(500)}`,
  );
  const inactive = result(
    "other",
    "getAriaSnapshot",
    `inactive ${"✓".repeat(500)}`,
  );
  evidence.set(stale, snapshot(active, "old", 1));
  evidence.set(current, snapshot(active, "new", 2));
  evidence.set(inactive, snapshot(other, "other", 1));
  const transcript: CanonicalMessage[] = [
    message,
    ...batch(stale),
    ...batch(current),
  ];
  const payloads: number[] = [];
  for (let i = 0; i < 100; i++) {
    transcript.push(
      ...batch(
        result(`action-${i}`, "click", `action ${i}: ${"界".repeat(100)}`),
      ),
    );
    const before = JSON.stringify(transcript);
    const projected = project(transcript, evidence, state, {
      optionalTextBytes: 2800,
    });
    if (!projected.ok) throw projected.error;
    const { messages } = projected.value;
    const serialized = JSON.stringify(messages);
    expect(messages.filter((item) => item === message)).toHaveLength(1);
    expect(serialized).toContain("latest verification");
    expect(serialized).not.toContain("superseded");
    expect(serialized).not.toContain("private-value");
    expect(JSON.stringify(transcript)).toBe(before);
    const required = JSON.stringify([
      { role: "system", content: session.systemPrompt },
      message,
    ]);
    const added = Buffer.byteLength(serialized) - Buffer.byteLength(required);
    expect(added).toBeLessThanOrEqual(2800);
    payloads.push(added);
  }
  expect(
    Math.max(...payloads.slice(20)) - Math.min(...payloads.slice(20)),
  ).toBeLessThan(100);
  expect(Buffer.byteLength(JSON.stringify(transcript))).toBeGreaterThan(
    Math.max(...payloads) * 10,
  );

  transcript.push(...batch(inactive));
  const constrained = project(transcript, evidence, state, {
    optionalTextBytes: 2300,
  });
  if (!constrained.ok) throw constrained.error;
  expect(JSON.stringify(constrained.value.messages)).not.toContain("inactive");
  const roomy = project(transcript, evidence, state);
  if (!roomy.ok) throw roomy.error;
  expect(JSON.stringify(roomy.value.messages)).toContain("inactive");
  state.set(other, { revision: 2 }); // another session owns the new generation
  const invalidated = project(transcript, evidence, state);
  if (!invalidated.ok) throw invalidated.error;
  expect(JSON.stringify(invalidated.value.messages)).not.toContain("inactive");
});

test("drops incomplete and duplicate batches; an oversized or cached view is not recovery evidence", () => {
  const oversized = result("oversized", "getAriaSnapshot", "界".repeat(500));
  const cached = result("cached", "getAriaSnapshot", "scoped data");
  const orphan = result("orphan", "click", "orphan");
  const repeated = result("duplicate", "click", "repeated result");
  const partial = batch(result("missing", "click", "missing result"))[0];
  const action = result("action", "click", "action executed");
  const state = new Map([[active, { revision: 3, snapshotId: "new" }]]);
  const evidence = new Map([
    [oversized, snapshot(active, "new", 3)],
    [cached, snapshot(active, "new", 3, "cached")],
  ]);
  const projected = project(
    [
      message,
      orphan,
      partial,
      ...batch(repeated),
      repeated,
      ...batch(oversized, cached, action),
    ],
    evidence,
    state,
    { optionalTextBytes: 950 },
  );
  if (!projected.ok) throw projected.error;
  expect([...projected.value.recoverySnapshots]).toEqual([]);
  expect(
    projected.value.messages
      .filter((item) => item.role === "tool")
      .map((item) => item.toolCallId),
  ).toEqual(["oversized", "cached", "action"]);
  const serialized = JSON.stringify(projected.value.messages);
  expect(serialized).toContain("Output omitted");
  expect(serialized).toContain("scoped data");
  expect(serialized).not.toContain("界");

  const rejected = project([message], evidence, state, { requestBytes: 20 });
  expect(rejected.ok).toBe(false);
  const required: CanonicalMessage[] = [
    { role: "system", content: session.systemPrompt },
    message,
  ];
  const minimum = project([message, ...batch(action)], evidence, state, {
    requestBytes: Buffer.byteLength(JSON.stringify(required)),
  });
  if (!minimum.ok) throw minimum.error;
  expect(minimum.value.messages).toEqual(required);
});

test("serializes the same complete mixed batch to Responses and Chat Completions", async () => {
  const stale = result("stale", "findElements", "superseded data");
  const fresh = result("fresh", "getAriaSnapshot", "fresh data");
  const action = result("action", "fillText", "action executed");
  const error = result("error", "click", "action failed", false);
  const image = result("image", "screenshot", "screenshot");
  image.content.push({ type: "image", imageUrl: screenshot });
  const large = result("large", "screenshot", "oversized image");
  large.content.push({
    type: "image",
    imageUrl: `${screenshot}${"a".repeat(1000)}`,
  });
  const evidence = new Map<ToolResultMessage, BrowserEvidence>([
    [stale, snapshot(active, "old", 1)],
    [fresh, snapshot(active, "new", 2)],
    ...[image, large].map(
      (item) =>
        [
          item,
          {
            purpose: "screenshot",
            tabId: active,
            snapshotId: "new",
            revision: 2,
          },
        ] as const,
    ),
  ]);
  const ids = ["stale", "fresh", "action", "error", "image", "large"];
  const projected = project(
    [message, ...batch(stale, fresh, action, error, image, large)],
    evidence,
    new Map([[active, { revision: 2, snapshotId: "new" }]]),
    { screenshotBytes: 50 },
  );
  if (!projected.ok) throw projected.error;
  expect([...projected.value.recoverySnapshots]).toEqual([[active, "new"]]);
  const request = {
    modelId: "fixture",
    tools: [],
    messages: projected.value.messages,
  };
  const responses = buildResponsesRequest(request).input as {
    type: string;
    call_id: string;
  }[];
  expect(
    responses
      .filter((item) => item.call_id)
      .map(({ type, call_id }) => [type, call_id]),
  ).toEqual([
    ...ids.map((id) => ["function_call", id]),
    ...ids.map((id) => ["function_call_output", id]),
  ]);

  const originalFetch = globalThis.fetch;
  let submitted = "";
  globalThis.fetch = (async (_url, init) => {
    submitted = String(init?.body);
    return new Response("data: [DONE]\n\n");
  }) as typeof fetch;
  try {
    for await (const _ of new OpenRouterTransport().streamChat(request, {
      config: {
        env: { OPENROUTER_API_KEY: "fixture" },
        preferences: {
          allowedUrls: [],
          autoAllowAllTabs: false,
          promptCaching: { enabled: false, minCharacters: 0 },
        },
      },
    })) {
      /* Consume the fixture stream. */
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  const wire = JSON.parse(submitted).messages;
  const assistant = wire.findIndex(
    (item: { role: string }) => item.role === "assistant",
  );
  expect(
    wire[assistant].tool_calls.map((call: { id: string }) => call.id),
  ).toEqual(ids);
  expect(
    wire
      .slice(assistant + 1)
      .map((item: { tool_call_id: string }) => item.tool_call_id),
  ).toEqual(ids);
  for (const encoded of [JSON.stringify(responses), submitted]) {
    for (const kept of [
      attachment,
      screenshot,
      "fresh data",
      "action executed",
      "action failed",
      "Output omitted",
    ]) {
      expect(encoded).toContain(kept);
    }
    for (const removed of [
      "superseded data",
      "private-value",
      "private-ref",
      "private.test",
      "oversized image",
    ]) {
      expect(encoded).not.toContain(removed);
    }
  }
});
