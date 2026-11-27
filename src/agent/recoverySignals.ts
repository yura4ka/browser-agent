import { ToolFailure } from "@/core/toolFailure";
import {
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
  const tabId = evidence && "tabId" in evidence ? evidence.tabId : call.tabId;
  const route =
    (evidence && "document" in evidence
      ? evidence.document?.route
      : undefined) ??
    (evidence && "documentUrl" in evidence
      ? Bun.hash(evidence.documentUrl)
      : undefined) ??
    call.document?.route;
  const failure =
    !result.ok && result.error instanceof ToolFailure
      ? result.error
      : undefined;
  const observation =
    evidence?.purpose === "snapshot" || evidence?.purpose === "search"
      ? evidence
      : undefined;
  const live =
    !evidence ||
    !("snapshotId" in evidence) ||
    (evidence.snapshotId === current?.snapshotId &&
      evidence.revision === current?.revision);
  const whole =
    result.ok && evidence && isRecoverySnapshot(evidence)
      ? evidence
      : undefined;
  const transition =
    result.ok && evidence?.purpose === "navigation"
      ? evidence.transition
      : undefined;
  const source =
    result.ok &&
    (evidence?.purpose === "document-text" || evidence?.purpose === "snapshot")
      ? evidence.source
      : undefined;
  const readback =
    result.ok &&
    (call.name === "fillText" ||
      call.name === "selectOption" ||
      call.name === "setChecked");
  const text =
    result.ok &&
    live &&
    evidence?.purpose === "document-text" &&
    source?.facts.length
      ? Bun.hash(JSON.stringify(source.facts))
      : undefined;
  const output =
    observation?.signature ??
    (result.ok &&
    (readback ||
      call.name === "inspectElement" ||
      call.name === "getTextContent")
      ? Bun.hash(JSON.stringify(result.value))
      : undefined);
  return {
    tabId,
    route,
    failure,
    whole,
    transition,
    live,
    readback,
    output,
    text,
    kind: evidence?.purpose,
    link: transition?.label,
    viewport:
      result.ok && evidence?.purpose === "screenshot"
        ? evidence.viewportSignature
        : undefined,
    facts: source?.facts.map((fact) => Bun.hash(JSON.stringify(fact))) ?? [],
    readKey:
      call.readKey ??
      (evidence?.purpose === "search" || evidence?.purpose === "search-miss"
        ? `query:${Bun.hash(evidence.queryKey)}`
        : observation
          ? `snapshot:${observation.wholePage ? "whole" : "scope"}`
          : undefined),
  };
}

export type RecoverySignal = ReturnType<typeof recoverySignal>;
