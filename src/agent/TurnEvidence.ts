import type { AssistantMessage, ToolResultMessage } from "@/core/messages";
import { ToolFailure } from "@/core/toolFailure";
import { clipUtf8 } from "@/services/browser/elementProjection";
import type {
  BrowserEvidence,
  ObservationState,
  SourceFact,
  SourceRead,
} from "@/services/browser/evidence";
import type { ToolResult } from "@/tools/types";

export const messageBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value));

export function browserData(label: string, data: unknown): AssistantMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "text",
        text: `[${label}]\n${JSON.stringify(data)}\n[End browser data]`,
      },
    ],
  };
}

const sourceLimit = 1350;
const totalLimit = 4096;
const rank = { overview: 0, focused: 2, text: 4, section: 4 };
const historicalLabel =
  "Historical browser data — prior read, not current verification";

// DOM projections already exclude private nodes and live controls. Also skip
// obvious credentials and private URL parameters rendered as visible prose.
const sensitive =
  /\b(?:password|passphrase|api[-_ ]?key|access[-_ ]?token|secret)\s*[:=]|https?:\/\/[^\s]*[?@#]|\bBearer\s+[A-Za-z0-9._-]+/i;

type Fact = {
  result: ToolResultMessage;
  tabId: string;
  documentId: number;
  routeKey?: bigint;
  key: bigint;
  rank: number;
  size: number;
  heading: string;
  excerpt: SourceFact;
  truncated: boolean;
};

function historicalData(
  tabId: string,
  heading: string,
  facts: SourceFact[],
  truncated: boolean,
) {
  return browserData(historicalLabel, {
    source: { tabId, heading },
    facts,
    truncated,
  });
}

export class TurnEvidence {
  readonly live = new Map<ToolResultMessage, BrowserEvidence>();
  readonly failures = new Map<ToolResultMessage, ToolFailure>();
  private facts: Fact[] = [];

  record(message: ToolResultMessage, result: ToolResult): void {
    if (!result.ok && result.error instanceof ToolFailure)
      this.failures.set(message, result.error);
    if (!result.evidence) return;
    this.ingest(message, result.evidence);
  }

  ingest(result: ToolResultMessage, evidence: BrowserEvidence): void {
    if ("source" in evidence) {
      const { source, ...live } = evidence;
      this.live.set(result, live);
      if (result.success && source)
        this.remember(result, evidence.tabId, source);
      return;
    }
    this.live.set(result, evidence);
  }

  project(lookup: (tabId: string) => ObservationState | undefined) {
    // Revoked tabs do not contribute or occupy space in the projected store.
    this.facts = this.facts.filter(({ tabId }) => lookup(tabId));
    return Array.from(
      Map.groupBy(this.facts, ({ result }) => result),
      ([result, facts]) => ({
        result,
        message: historicalData(
          facts[0].tabId,
          facts[0].heading,
          facts.map(({ excerpt }) => excerpt),
          facts.some(({ truncated }) => truncated),
        ),
      }),
    );
  }

  private remember(
    result: ToolResultMessage,
    tabId: string,
    source: SourceRead,
  ) {
    const { documentId } = source;
    const sameSource = (entry: Fact) =>
      entry.tabId === tabId && entry.documentId === documentId;
    const heading =
      source.heading && !sensitive.test(source.heading)
        ? clipUtf8(source.heading, 96)
        : undefined;
    for (const fact of source.facts) {
      const importance =
        rank[source.kind] +
        Number(fact.kind === "definition" || fact.kind === "row");
      const values =
        "text" in fact
          ? [fact.text]
          : "cells" in fact
            ? fact.cells
            : [fact.term, fact.definition];
      if (values.some((value) => sensitive.test(value))) continue;
      // Cross-deduplicate explicit paragraph reads and overview paragraphs.
      const key = Bun.hash(JSON.stringify("text" in fact ? fact.text : fact));
      const duplicate = this.facts.find(
        (entry) =>
          entry.key === key &&
          (sameSource(entry) ||
            (entry.tabId === tabId &&
              source.routeKey !== undefined &&
              entry.routeKey === source.routeKey)),
      );
      if (duplicate && duplicate.rank >= importance) continue;
      const display = heading ?? "Unlabeled document";
      const bytes = (fact: SourceFact, truncated: boolean) =>
        messageBytes(historicalData(tabId, display, [fact], truncated)) + 1;
      let truncated = source.truncated || heading !== source.heading;
      let excerpt = fact;
      if (bytes(fact, truncated) > sourceLimit && "text" in fact) {
        const chars = Array.from(clipUtf8(fact.text, sourceLimit));
        let low = 0;
        let high = chars.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          const prefix = { ...fact, text: chars.slice(0, mid).join("") };
          if (bytes(prefix, true) <= sourceLimit) low = mid;
          else high = mid - 1;
        }
        if (low === 0) continue;
        excerpt = { ...fact, text: chars.slice(0, low).join("") };
        truncated = true;
      }
      const size = bytes(excerpt, truncated);
      if (size > sourceLimit) continue; // Don't split a label from its value.
      if (duplicate)
        this.facts = this.facts.filter((entry) => entry !== duplicate);
      this.facts.push({
        result,
        tabId,
        documentId,
        routeKey: source.routeKey,
        key,
        rank: importance,
        size,
        excerpt,
        heading: display,
        truncated,
      });
      this.evict(sourceLimit, sameSource);
      this.evict(totalLimit, () => true);
    }
  }

  private evict(limit: number, matches: (entry: Fact) => boolean): void {
    const ordered = this.facts.filter(matches).sort((a, b) => a.rank - b.rank);
    let size = ordered.reduce((sum, entry) => sum + entry.size, 0);
    const removed = new Set<Fact>();
    for (const entry of ordered) {
      if (size <= limit) break;
      removed.add(entry);
      size -= entry.size;
    }
    if (!removed.size) return;
    const partialReads = new Set(Array.from(removed, ({ result }) => result));
    this.facts = this.facts.filter((entry) => !removed.has(entry));
    for (const entry of this.facts)
      if (partialReads.has(entry.result)) entry.truncated = true;
  }
}
