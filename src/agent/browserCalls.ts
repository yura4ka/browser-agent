import z from "zod";
import type { ToolCall } from "@/core/messages";
import { browserMutations, browserTabIdSchema } from "@/core/taskCheckpoint";
import type { ObservationState } from "@/services/browser/evidence";
import { elementSearchKey } from "@/services/browser/observationRendering";
import { newTabTool } from "@/tools/tools/browser/newTabTool";
import {
  elementTargetArgsSchema,
  findElementsArgsSchema,
  observationArgsSchema,
  textReadArgsSchema,
} from "@/tools/tools/browser/schemas";

export type BrowserMutation = (typeof browserMutations)[number];

export function isBrowserMutation(
  toolName: string,
): toolName is BrowserMutation {
  return browserMutations.some((name) => name === toolName);
}

const tabTarget = z.object({ tabId: browserTabIdSchema });

export function browserTabId(call: ToolCall): string | undefined {
  try {
    const args =
      typeof call.args === "string" ? JSON.parse(call.args) : call.args;
    return tabTarget.safeParse(args).data?.tabId;
  } catch {
    return undefined;
  }
}

export function classifyBrowserCall(
  call: ToolCall,
  lookup: (tabId: string) => ObservationState | undefined,
) {
  const name = call.toolName;
  let parsed: unknown = call.args;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // Invalid arguments still go through the dispatcher, for correction.
    }
  }
  const args = parsed !== null && typeof parsed === "object" ? parsed : {};
  const tabId =
    "tabId" in args && typeof args.tabId === "string" ? args.tabId : undefined;
  const state = tabId ? lookup(tabId) : undefined;
  const targetKey = (ref: string) =>
    state?.targetKey?.(ref)?.toString() ?? `ref:${digest(ref)}`;
  const search =
    name === "findElements"
      ? findElementsArgsSchema.safeParse(parsed).data
      : undefined;
  const snapshot =
    name === "getAriaSnapshot"
      ? observationArgsSchema.safeParse(parsed).data
      : undefined;
  const open =
    name === "newTab"
      ? newTabTool.argsSchema.safeParse(parsed).data
      : undefined;
  const query = search
    ? digest(
        elementSearchKey({
          ...search,
          scopeRef: search.scopeRef && targetKey(search.scopeRef),
        }),
      )
    : undefined;
  const scroll = name === "scroll" || name === "scrollIntoView";
  const read =
    name === "getTextContent"
      ? textReadArgsSchema.safeParse(parsed)
      : name === "inspectElement"
        ? elementTargetArgsSchema.safeParse(parsed)
        : undefined;
  const target =
    "ref" in args && typeof args.ref === "string"
      ? targetKey(args.ref)
      : undefined;
  const mode =
    "mode" in args && args.mode === "section" ? "section" : "element";
  const scope = snapshot?.scopeRef ? targetKey(snapshot.scopeRef) : undefined;
  return {
    name,
    tabId,
    query,
    target,
    scroll,
    mutation: isBrowserMutation(name),
    document: state?.document,
    snapshotId: state?.snapshotId,
    key: `${name}:${digest(canonical(parsed))}`,
    entry: open ? digest(new URL(open.url).href) : undefined,
    separateCopy: open?.separateCopy === true,
    readKey:
      query ??
      (snapshot
        ? `snapshot:${scope ?? "whole"}`
        : target && read?.success
          ? `${name}:${target}:${mode}`
          : undefined),
    wholeSnapshot: !!snapshot && !snapshot.scopeRef,
  };
}

export type RecoveryCall = ReturnType<typeof classifyBrowserCall>;

export function recoveryDiagnostic(call: RecoveryCall) {
  return {
    tabId: browserTabIdSchema.safeParse(call.tabId).data,
    tool:
      call.mutation ||
      [
        "getAriaSnapshot",
        "getTextContent",
        "inspectElement",
        "findElements",
        "listTabs",
        "newTab",
        "getNavigationPolicy",
        "screenshot",
      ].includes(call.name)
        ? call.name
        : "other",
  };
}

function canonical(value: unknown): string {
  try {
    return (
      JSON.stringify(value, (_, item: unknown) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
            )
          : item,
      ) ?? ""
    );
  } catch {
    return "";
  }
}

function digest(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}
