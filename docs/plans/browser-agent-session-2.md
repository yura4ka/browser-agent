# Session 2 implementation plan: bound model context and measure results

**Goal:** Keep long-running browser tasks grounded in current evidence without replaying the full transcript on every model request.

**Scope:** Model-input projection, factual checkpoints. Keep the Session 1 browser contracts and authorization rules. Prompt migration stays out of scope: saved prompts are not rewritten. Use fresh sessions for benchmark comparisons unless the case specifically tests resumption.

## 1. Build a projection at the model request boundary

1. Split [`Agent.runTurn`](../../src/agent/agent.ts) into two views of the same work: an append-only turn transcript for events and persistence, and an independently rebuilt model input before each streamed request. [`ContextManager`](../../src/agent/ContextManager.ts) owns the projection. A provider does not need to know how a browser snapshot works.
2. Carry browser evidence metadata separately from result text: tool purpose, tab ID, snapshot ID, whether it is a new generation or a cached view, and call/result IDs. Older sessions support is not necessary. Do not infer live refs by parsing human-facing output or scanning arbitrary page text. Check current evidence with the browser service at projection time; a subsequent race still fails at the browser boundary.
3. Normalize the transcript into complete assistant call/result groups. Retain a batch with all its matching tool results, substitute a short placeholder for an individual superseded payload if the batch is still needed, or drop the whole group. Do not replay an interrupted batch with unmatched calls or orphan results. If useful, preserve an aborted or failed turn as a sanitized status note. Avoid promoting raw prior content or errors to system instructions.
4. Allocate the budget in order: saved system prompt and full current user request; compact task checkpoint and active tab; latest relevant **current** observation(s) by tab, prioritizing the active tab; recent action outcomes and useful complete groups; optional older conversational context. Cap optional content by UTF-8 bytes and cap image count and image bytes separately. Make the budget configurable for tests. Start with a provisional 24 KiB allowance for optional text and up to one recent screenshot with a separate cap; tune using the baseline rather than treating bytes as provider tokens. Never silently truncate or omit the current user request, its attachments, or saved instructions. If these alone exceed a supported request limit, send no optional history and surface a clear limit when necessary.
5. Treat a browser ref as actionable only when the current session and tab still own its generation. Remove superseded raw payloads and do not present historical refs as live in retained argument examples or summaries. Keep stable facts such as the selected row label or confirmed result separately. Preserve retained payloads as tool data, not trusted instructions.

**Exit check:** A long scripted turn exceeds the old context size, but projected optional context plateaus. The original request, constraints, latest live evidence, and recent verification survive; persisted history is unchanged. Changing tabs, navigating, or sharing a page does not replay stale references.

## 2. Keep a small factual checkpoint

- Start with structured facts produced from verified outcomes and bounded task updates, not a second summarization model or a copy of assistant reasoning. Store only what was verified (with limited evidence provenance), the active tab when known, remaining work, and the condition that would confirm completion. Distinguish pending or claimed progress from verified progress. Do not store private reasoning, submitted field values, screenshot data, or live refs in checkpoints.
- Prefer deterministic extraction for facts the app can establish. If model-authored progress is necessary, use a small validated format, treat it as untrusted, and never label it verified without supporting evidence. The current user request overrides any checkpoint.
- Persist checkpoints separately as optional session/turn metadata only if they are needed on resumption. On resume, restore relevant facts, not authorization or live refs; re-observe before acting if live evidence is unavailable. Set size and item limits, and test clearing or replacing progress when the user changes the task.

**Exit check:** A multi-step test crosses the compaction boundary and resumes after restart; it keeps verified progress without repeating a committed action or mistaking an unverified attempt for success.

## 3. Test both provider formats and recovery behavior

- Test canonical projection, then serialize identical fixtures through [`ChatGPTPlanMessageBuilder`](../../src/providers/ChatGPTPlan/ChatGPTPlanMessageBuilder.ts) and [`OpenRouterTransport`](../../src/providers/OpenRouter/OpenRouterTransport.ts). Assert that each emitted result matches a retained call ID and that batched observations, actions, failures, and screenshot results are represented in valid provider order.
- Cover same-turn supersession, cached scoping, shared tab invalidation, inactive-tab eviction, a resumed legacy session, a user correction, missing results on abort, and oversize optional content. Verify that recovery instructions survive while relevant and that context trimming cannot bypass the post-failure observation requirement.
- Run focused `bun test`, `bunx tsc --noEmit`, `bun run check:write`, and `bun run check` before rollout. Record unrelated repository baseline failures separately.