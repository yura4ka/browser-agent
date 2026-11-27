# Ref-first browser agent

**Goal:** Reduce tool-schema tokens, invalid arguments, wrong-target actions, and context growth. The default loop becomes **observe → act on a returned ref → verify**.

See the [current browser tool flow](../browser-tool-flow.md) for what shipped in Session 1 and the [Session 2 implementation plan](browser-agent-session-2.md) for what remains.

## 1. Return bounded observations with actionable refs

- Keep the public name `getAriaSnapshot` to avoid an unnecessary rename. Use Playwright `page.ariaSnapshot({ mode: "ai" })` and resolve refs with `page.getByRef(ref)`. Use `ariaSnapshotJSON({ mode: "ai" })` if structured traversal is needed for scoping, search, or output budgeting. Verify the installed Playwright behavior for scoped snapshots and iframe refs with browser tests before relying on it.
- Accept `{ tabId }` for a page overview or `{ tabId, snapshotId, scopeRef }` for a scoped observation. Reuse the latest observation tree for scoping where practical; if a new Playwright snapshot is taken, return a new generation. Include tab ID, snapshot ID, and compact role/name/state plus enough surrounding context to distinguish duplicate controls. Use bounded depth, node count, and output length; trim at complete entries and signal truncation with a clear next step.
- Track which refs were issued for each observation in the browser subsystem, scoped to the session and authorized tab. Recheck authorization at use time. Invalidate refs when their underlying Playwright snapshot is superseded, the document changes, or the tab closes or loses access. Account for a new Playwright snapshot of a shared page invalidating refs from another session. A missing or detached node must fail without silently retargeting a similar element.

**Read first:** `src/tools/tools/browser/getAriaSnapshotTool.ts`, `src/tools/tools/browser/schemas.ts`, `src/services/browser/BrowserRuntime.ts`, `src/services/browser/BrowserService.ts`, `src/services/browser/types.ts`. Consult `src/services/browser/TabRegistry.ts` and `src/services/browser/BrowserPolicy.ts` only for lifecycle and authorization.

## 2. Replace locator arguments with refs; keep one search fallback

- All element actions take `{ tabId, snapshotId, ref }` plus only their action-specific arguments. This includes `click`, `fillText`, `clear`, `setChecked`, `selectOption`, `scrollIntoView`, and `highlight` if it stays registered. Migrate any remaining element-targeted readers to the same contract. Tab-level operations still use tab IDs, not element refs.
- Do not expose `LocatorDef`, regex unions, CSS/XPath, or composition in any default tool schema. Keep Playwright locators as an implementation detail. Keep `getTextContent` only as a bounded, ref-targeted reader for visible text not covered by snapshots. Prefer `fillText` for replacing field contents; keep `clear` for explicitly clearing a field.
- Keep a single read-only `findElements` fallback for targets omitted by the compact snapshot. Give it a flat schema: `{ tabId, text?, role?, scopeRef?, snapshotId? }`, requiring `text` or `role` and requiring `snapshotId` when `scopeRef` is present. Match observed names/text literally and narrow by role/scope. Return a bounded set of candidates with usable refs and disambiguating context, or a clear no-match result. Use the same ref generation rules as `getAriaSnapshot`; never match and act in one call or silently select the first candidate.

**Read first:** `src/tools/tools/browser/schemas.ts`, the affected `*Tool.ts` files in that directory, `src/tools/tools/browser/index.ts`, `src/app/AppController.ts` (tool registration), and `src/services/browser/BrowserService.ts`. Read `src/services/browser/locator/schema.ts`, `src/services/browser/locator/resolveLocator.ts`, and `src/services/browser/locator/ariaRoles.ts` only to identify reusable internals or obsolete call sites.

## 3. Replace raw HTML with `inspectElement`

- Unregister `getHtmlContent` and remove the model-facing whole-page path. Add `inspectElement({ tabId, snapshotId, ref })` for cases where a snapshot doesn't expose enough detail about a known element.
- Build a compact projection from the element instead of serializing and trimming `innerHTML`. Allowlist useful fields such as tag, role, input type, and relevant state. Omit scripts, styles, comments, SVG geometry, inline event handlers, arbitrary `data-*` attributes, and descendant markup. Omit live field values, hidden inputs, and editable content; redact potentially sensitive URL components if links are returned. Do not echo arbitrary text or attribute values by default.
- Enforce a small non-overridable budget (start at 2 KiB UTF-8, including truncation notice). Limit individual fields before serialization and stop at complete fields. Treat returned page content as untrusted data, not instructions.

**Read first:** `src/tools/tools/browser/getHtmlContentTool.ts`, `src/tools/tools/browser/getTextContentTool.ts`, `src/services/browser/BrowserService.ts`, `src/services/browser/BrowserRuntime.ts`, and the tool registration in `src/app/AppController.ts`.

## 4. Give failures a next step

- Return a short error code, relevant field or target, and a safe next step. Examples: `INVALID_ARGS` → fix the named field; `STALE_REF` → refresh the affected tab; `NO_MATCH` → broaden the query or change scope; `AMBIGUOUS_TARGET` → choose from returned candidates; `NOT_ACTIONABLE` → observe the current state before retrying; `ACCESS_DENIED` → stop or ask the user. Use specific codes only when the app can establish the cause. Keep raw Playwright errors, submitted values, and stack traces out of model-facing hints.
- Detect repeated identical failures within a turn using normalized arguments and the tab/observation state. After a bounded retry on unchanged evidence, require a fresh observation, a different strategy, or a user question. If an action may already have taken effect, verify it before retrying.

**Read first:** `src/tools/ToolManager.ts`, `src/tools/types.ts`, `src/core/Result.ts`, `src/services/browser/BrowserRuntime.ts`, and the tool loop and error formatting in `src/agent/agent.ts`. Keep `ToolManager` focused on validation and dispatch; browser-specific recovery belongs in the browser subsystem or agent loop.

## 5. Keep current evidence in the model context

- Build the model input on every iteration from a bounded projection, not an ever-growing copy of the full transcript. Preserve the current user request and constraints, active tab, latest relevant observation per tab, and recent action outcomes. For longer work, carry a short checkpoint of verified facts, remaining work, and what would confirm completion. Do not store or replay private reasoning.
- Replace superseded observation payloads with short placeholders or remove whole call/result groups. Preserve pairing for batched calls and never present old refs as live. Keep still-needed extracted facts even when their source payload is dropped. Keep full persisted history separate from model context; new tool results should already be bounded and redacted where applicable.

**Read first:** `src/agent/agent.ts`, `src/agent/ContextManager.ts`, `src/core/messages.ts`, `src/core/session.ts`. Consult provider serializers only when testing tool-call/result pairing: `src/providers/ChatGPTPlan/ChatGPTPlanMessageBuilder.ts` and `src/providers/OpenRouter/OpenRouterTransport.ts`.

## 6. Shorten and update the system prompt

- Use a ReAct-style feedback loop: **observe current state → privately decide the smallest useful next step → act using a current ref → verify the expected result → continue or stop**. Encourage a brief factual checkpoint for multi-step tasks, not an exposed chain of thought. Ask for clarification when the correct action or authorization cannot be established from the user’s request and current evidence.
- Show one concise ref example and the fallback order: scoped snapshot, `findElements`, then `inspectElement` when metadata is needed. Clarify that a tool reporting execution is not proof the task succeeded. Keep authorization, untrusted-page-content, and confirmation rules. Remove locator composition examples and references to retired tools.
- Use the new prompt for new sessions. Automatic prompt migration is deferred: resumed sessions keep the prompt they already have, including the old built-in prompt. Use a new session to pick up the ref-first instructions.

**Read first:** `src/core/systemPrompt.ts`, `src/agent/ContextManager.ts`, `src/app/AppController.ts` (session creation), `src/storage/JsonSessionStore.ts`.

## Verification and rollout

1. Ship the ref contract, fallback tools, and matching prompt together. Test duplicate names, scoped matching, iframe refs, detached elements, navigation, cross-session isolation, access revocation, and stale refs after a new snapshot. Assert that exposed browser schemas contain no recursive locator definitions and that element mutations reject old locator arguments.
2. Test inspection on a page with large SVGs, oversized attributes, scripts, and sensitive fields. Assert the byte cap and verify that raw HTML and secret values never reach the model. Test invalid arguments, no matches, ambiguous targets, and bounded repeat-failure handling.
3. Test model context across a long single turn and a resumed session. Check that the original request and verified progress survive, obsolete payloads are dropped, and batched tool calls and results remain paired.
4. Compare matched benchmark runs for request schema bytes, input tokens per run, invalid-argument rate, wrong-target actions, recovery rate, and task success. Update named counters in `benchmarks/runner/metrics.ts` to match the registered tool names before comparing; check `src/agent/agent.ts` if the reported token counts are cumulative only for the latest request rather than summed across a run.
5. Follow `AGENTS.md`: run focused `bun test` coverage, `bunx tsc --noEmit`, `bun run check:write`, and `bun run check` during implementation. The review baseline passed TypeScript but had five unrelated Biome formatting failures; leave unrelated changes out of the implementation.
