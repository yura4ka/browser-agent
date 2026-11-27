import { ToolFailure } from "@/core/toolFailure";
import {
  type BrowserEvidence,
  isRecoverySnapshot,
  type ObservationState,
} from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";
import type { RecoveryCall } from "./browserCalls";

export function recoverySignal(
  call: RecoveryCall,
  result: ToolResult,
  current?: ObservationState,
) {
  const evidence = result.evidence;
  const live = isLiveEvidence(evidence, current);
  const readback = result.ok && isReadbackTool(call.name);

  const transition =
    result.ok && evidence?.purpose === "navigation"
      ? evidence.transition
      : undefined;
      
  const sourceFacts =
    result.ok &&
    (evidence?.purpose === "document-text" || evidence?.purpose === "snapshot")
      ? evidence.source?.facts
      : undefined;

  return {
    tabId: evidence && "tabId" in evidence ? evidence.tabId : call.tabId,
    route: evidenceRoute(evidence) ?? call.document?.route,
    failure:
      !result.ok && result.error instanceof ToolFailure
        ? result.error
        : undefined,
    whole:
      result.ok && evidence && isRecoverySnapshot(evidence)
        ? evidence
        : undefined,
    transition,
    live,
    readback,
    output: outputFingerprint(call.name, result, readback),
    text:
      live && evidence?.purpose === "document-text" && sourceFacts?.length
        ? Bun.hash(JSON.stringify(sourceFacts))
        : undefined,
    kind: evidence?.purpose,
    link: transition?.label,
    viewport:
      result.ok && evidence?.purpose === "screenshot"
        ? evidence.viewportSignature
        : undefined,
    facts: sourceFacts?.map((fact) => Bun.hash(JSON.stringify(fact))) ?? [],
    readKey: call.readKey ?? evidenceReadKey(evidence),
  };
}

export type RecoverySignal = ReturnType<typeof recoverySignal>;

function evidenceRoute(evidence: BrowserEvidence | undefined) {
  if (!evidence) return undefined;

  const route = "document" in evidence ? evidence.document?.route : undefined;
  return (
    route ??
    ("documentUrl" in evidence ? Bun.hash(evidence.documentUrl) : undefined)
  );
}

function isLiveEvidence(
  evidence: BrowserEvidence | undefined,
  current: ObservationState | undefined,
) {
  if (!evidence || !("snapshotId" in evidence)) return true;

  return (
    evidence.snapshotId === current?.snapshotId &&
    evidence.revision === current?.revision
  );
}

function isReadbackTool(name: string) {
  return (
    name === "fillText" || name === "selectOption" || name === "setChecked"
  );
}

function outputFingerprint(
  name: string,
  result: ToolResult,
  readback: boolean,
) {
  const evidence = result.evidence;
  if (evidence?.purpose === "snapshot" || evidence?.purpose === "search") {
    if (evidence.signature !== undefined) return evidence.signature;
  }

  const readsOutput =
    readback || name === "inspectElement" || name === "getTextContent";
  if (!result.ok || !readsOutput) return undefined;

  return Bun.hash(JSON.stringify(result.value));
}

function evidenceReadKey(evidence: BrowserEvidence | undefined) {
  if (evidence?.purpose === "search" || evidence?.purpose === "search-miss") {
    return `query:${Bun.hash(evidence.queryKey)}`;
  }

  if (evidence?.purpose === "snapshot") {
    return `snapshot:${evidence.wholePage ? "whole" : "scope"}`;
  }
}
