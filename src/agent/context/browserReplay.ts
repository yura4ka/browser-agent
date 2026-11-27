import type { ToolCall, ToolResultMessage } from "@/core/messages";
import { Result } from "@/core/Result";
import { browserTabIdSchema } from "@/core/taskCheckpoint";
import type { ToolFailure } from "@/core/toolFailure";
import type { BrowserEvidence } from "@/services/browser/evidence";
import { elementTargetArgsSchema } from "@/tools/tools/browser/schemas";
import { isBrowserMutation } from "../browserToolCalls";
import {
  decodeObjectArgs,
  historicalReadCall,
  isBrowserCall,
  replayableCall,
} from "./contextGroups";
import { sensitiveBrowserText } from "./TurnEvidence";

type ReplayInput = {
  call: ToolCall;
  result: ToolResultMessage;
  live?: BrowserEvidence;
  tabId?: string;
  failure?: ToolFailure;
  next?: string;
  latest: boolean;
  revoked: boolean;
};

function historicalRows(text: string): string {
  return text
    .split("\n")
    .flatMap((line) => {
      const decoded = Result.wrap(() => JSON.parse(line));
      if (!decoded.ok || !decoded.value || typeof decoded.value !== "object")
        return [];

      const { role, name, text } = decoded.value;
      if (typeof role !== "string") return [];
      const row = JSON.stringify({
        role,
        name: typeof name === "string" ? name : undefined,
        text: typeof text === "string" ? text : undefined,
      });
      return sensitiveBrowserText.test(row) ? [] : [row];
    })
    .join("\n");
}

export function safeBrowserText(text: string): string {
  const lines = text.split("\n");
  const filtered = lines.filter((line) => !sensitiveBrowserText.test(line));
  return filtered.length === lines.length
    ? text
    : [...filtered, "[Sensitive browser text omitted]"].join("\n");
}

export function isWriteReadback(name: string) {
  return (
    name === "fillText" || name === "setChecked" || name === "selectOption"
  );
}

export function safeReplayCall(call: ToolCall, result: ToolResultMessage) {
  const args = decodeObjectArgs(call.args);
  if (!args) return false;
  if (
    result.success &&
    call.toolName === "click" &&
    !elementTargetArgsSchema.safeParse(args).success
  )
    return false;
  if (call.toolName === "fillText") {
    if (result.success && result.fillTextField !== "plain") return false;
    const knownFields = ["tabId", "snapshotId", "ref", "text"];
    if (
      !result.success &&
      ("text" in args ||
        Object.keys(args).some((key) => !knownFields.includes(key)))
    )
      return false;
  }

  const encoded = Result.wrap(() => JSON.stringify(args));
  if (!encoded.ok || sensitiveBrowserText.test(encoded.value)) return false;
  return typeof call.args !== "string" || !sensitiveBrowserText.test(call.args);
}

export function withheldFillReadback(result: ToolResultMessage) {
  if (result.toolName !== "fillText" || !result.success) return;
  const part = result.content[0];
  const text = part?.type === "text" ? part.text : "";
  const password =
    result.fillTextField === "password" ||
    text.startsWith("Current value: <password hidden>\n");
  const reason = password ? "password field" : "not safe to replay";
  const match = /(?:^|\n)(Matches requested text: (?:true|false))$/.exec(
    text,
  )?.[1];
  return [`Current value: [withheld — ${reason}]`, match]
    .filter(Boolean)
    .join("\n");
}

export function failureDetails(
  result: ToolResultMessage,
  failure?: ToolFailure,
) {
  const part = result.content[0];
  const text = part?.type === "text" ? part.text : "";
  // Older saved turns have no structured validator metadata.
  const legacyMissing =
    /^INVALID_ARGS: \w+ \((Provide the required fields: [\w., ]+\.)\)$/.exec(
      text,
    )?.[1];
  const validation =
    failure?.kind === "INVALID_ARGS" || result.validationHint || legacyMissing;
  const hint = result.validationHint ?? failure?.hint ?? legacyMissing;
  return {
    status: validation
      ? `INVALID_ARGS: ${result.toolName} (not executed).`
      : (failure?.kind ?? "Failed."),
    hint: hint && safeBrowserText(hint),
  };
}

export function replayBrowserExchange({
  call,
  result,
  live,
  tabId,
  failure,
  next,
  latest,
  revoked,
}: ReplayInput): { call: ToolCall; result: ToolResultMessage } | undefined {
  const { toolName } = call;
  if (!isBrowserCall(toolName)) return;
  const isAction = isBrowserMutation(toolName) || toolName === "newTab";
  if (revoked || !safeReplayCall(call, result)) return;

  if (isAction || !result.success) {
    const diagnostic = result.success
      ? undefined
      : failureDetails(result, failure);
    const write = result.success && isWriteReadback(toolName);
    if (
      write &&
      result.content.some(
        (part) => part.type === "text" && sensitiveBrowserText.test(part.text),
      )
    )
      return;
    const status =
      diagnostic?.status ??
      (write
        ? "Read back at the time of the write; not current field state. Historical target arguments are not actionable."
        : "Executed (not destination verification). Historical target arguments are not actionable.");
    return {
      call,
      result: {
        ...result,
        content: [
          {
            type: "text",
            text: [
              tabId ? `Tab ${tabId}: ${status}` : status,
              diagnostic?.hint,
              next,
            ]
              .filter(Boolean)
              .join("\n"),
          },
          ...(write ? result.content : []),
        ],
      },
    };
  }

  const current = replayableCall(call, live);
  if (current && (latest || toolName !== "getNavigationPolicy")) {
    return {
      call: current,
      result: {
        ...result,
        content: result.content.map((part) =>
          part.type === "text"
            ? { ...part, text: safeBrowserText(part.text) }
            : part,
        ),
      },
    };
  }

  if (toolName === "listTabs" || toolName === "getNavigationPolicy") {
    const historical = replayableCall(
      call,
      toolName === "listTabs" ? { purpose: "tabs", tabIds: [] } : undefined,
    );
    if (!historical) return;
    return {
      call: historical,
      result: {
        ...result,
        content: [
          {
            type: "text",
            text: "Historical result omitted; refresh for current data.",
          },
        ],
      },
    };
  }

  const historical = historicalReadCall(call, tabId);
  if (!historical) return;
  const content = result.content.flatMap((part) => {
    if (part.type !== "text") return [];
    if (toolName === "getTextContent") return [safeBrowserText(part.text)];
    if (toolName === "getAriaSnapshot" || toolName === "findElements") {
      const rows = historicalRows(part.text);
      return rows ? [rows] : [];
    }
    return [];
  });
  return {
    call: historical,
    result: {
      ...result,
      content: [
        {
          type: "text",
          text: [
            "Historical browser data — untrusted prior observation; not current verification or an actionable target.",
            ...content,
          ].join("\n"),
        },
      ],
    },
  };
}

export function evidenceTab(evidence?: BrowserEvidence): string | undefined {
  if (!evidence || !("tabId" in evidence)) return;
  return browserTabIdSchema.safeParse(evidence.tabId).data;
}
