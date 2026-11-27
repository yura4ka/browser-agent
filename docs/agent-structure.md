# Agent folder structure

[`src/agent/`](../src/agent/) runs a conversation turn. It builds the model request, streams responses, dispatches tool calls, and records progress for later turns. Tool argument validation and browser access checks belong to [`ToolManager`](../src/tools/ToolManager.ts) and [`BrowserService`](../src/services/browser/BrowserService.ts), respectively.

## Turn orchestration

| Path | Responsibility |
| --- | --- |
| [`agent.ts`](../src/agent/agent.ts) | Coordinates the model and tool loop, emits turn events, and saves the turn outcome. |
| [`types.ts`](../src/agent/types.ts) | Defines the public turn input and event types: `AgentDeps` and `AgentEvent`. Feature-specific types stay with their modules. |
| [`TurnCheckpoint.ts`](../src/agent/TurnCheckpoint.ts) | Records browser progress and pending actions. An explicit continuation can inherit the previous checkpoint. |
| [`browserToolCalls.ts`](../src/agent/browserToolCalls.ts) | Shares browser mutation detection and tab ID extraction across checkpointing, context, and recovery. |

## Context: what the model sees

- [`context/ContextManager.ts`](../src/agent/context/ContextManager.ts) owns the request budget, selects candidates, and assembles the final message order.
- [`context/contextCandidates.ts`](../src/agent/context/contextCandidates.ts) gathers candidates from the current turn and prior history. [`context/recoveryContext.ts`](../src/agent/context/recoveryContext.ts) prepares required recovery guidance and identifies required snapshots.
- [`context/contextGroups.ts`](../src/agent/context/contextGroups.ts) groups messages and tool results. [`context/browserProjection.ts`](../src/agent/context/browserProjection.ts) turns those groups and browser evidence into candidates for the model request.
- [`context/TurnEvidence.ts`](../src/agent/context/TurnEvidence.ts) tracks current-turn evidence and retains bounded historical facts. [`context/projectedMessages.ts`](../src/agent/context/projectedMessages.ts) formats browser data blocks and measures serialized message size.

## Recovery: when to retry, verify, or stop

- [`recovery/TurnToolRecovery.ts`](../src/agent/recovery/TurnToolRecovery.ts) coordinates checks before dispatch and updates recovery state after each result. [`recovery/recoveryCalls.ts`](../src/agent/recovery/recoveryCalls.ts) classifies calls, while [`recovery/recoverySignals.ts`](../src/agent/recovery/recoverySignals.ts) translates results into progress signals.
- [`recovery/TurnVerification.ts`](../src/agent/recovery/TurnVerification.ts) tracks actions that need verification before another mutation. [`recovery/TurnLoopRecovery.ts`](../src/agent/recovery/TurnLoopRecovery.ts) tracks stalls and decides when to stop repeating unproductive work.
- [`recovery/NavigationRecovery.ts`](../src/agent/recovery/NavigationRecovery.ts), [`recovery/ReadRecovery.ts`](../src/agent/recovery/ReadRecovery.ts), and [`recovery/DocumentRecoveryProgress.ts`](../src/agent/recovery/DocumentRecoveryProgress.ts) handle navigation cycles, repeated reads, and per-document progress, respectively.

Recovery and context meet at the next model request: recovery reports blockers and verification needs, and context decides how to present that information alongside the relevant evidence. For an example of the full browser workflow, see [Browser tool use](browser-tool-flow.md).

Tests live beside their modules. Start with [`agent.test.ts`](../src/agent/agent.test.ts) for turn-level behavior, [`ContextManager.test.ts`](../src/agent/context/ContextManager.test.ts) for request assembly, or [`TurnToolRecovery.test.ts`](../src/agent/recovery/TurnToolRecovery.test.ts) for retry and verification behavior.
