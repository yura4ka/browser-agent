import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import { utf8Length } from "./elementProjection";
import {
  indexedRows,
  isLandmark,
  type Observation,
  type ObservationNode,
} from "./observationIndex";
import type { ElementSearch } from "./types";

const headingHint =
  'A heading ref scopes to the heading itself, not the content that follows it. Use getTextContent with mode: "section" to read the following section.';
const captureNotice =
  "Capture limit reached; uncaptured entries cannot be searched.";
const searchHint =
  "Read a relevant match with getTextContent, or narrow by text, role, or container.";
const overviewHint =
  'Use findElements on this snapshot with role "heading" and a distinguishing word to continue the heading index, or search by label, role, or container. Do not scroll to recover omitted entries.';

type IndexedRow = ReturnType<typeof indexedRows>[number];
type Candidate = { row: IndexedRow; depth?: number; score?: number };

const normalize = (text?: string) =>
  text?.trim().replace(/\s+/g, " ").toLowerCase() || undefined;

export function elementSearchKey(search: ElementSearch): string {
  return JSON.stringify([
    search.scopeRef ?? null,
    search.role ?? null,
    normalize(search.text) ?? null,
  ]);
}

const controlRoles = new Set([
  "button",
  "checkbox",
  "combobox",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);
export const isControlRole = (role: string) => controlRoles.has(role);

function layoutWrapper({ role, name, text, state }: ObservationNode["entry"]) {
  return role === "generic" && !name && !text && !Object.keys(state).length;
}

function label(node?: ObservationNode) {
  return (node?.entry.name ?? node?.entry.text)?.slice(0, 80);
}

function rowLabels(node: ObservationNode): string[] {
  const fact = node.sourceFact;
  if (fact?.kind === "row") return fact.cells;
  if (fact?.kind === "definition") return [fact.term, fact.definition];
  if (fact?.kind === "paragraph") return [fact.text];
  return [];
}

function context({ node, heading, region }: IndexedRow) {
  const under: string[] = [];
  let row: string | undefined;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.entry.role === "row" && !row) {
      row = (rowLabels(parent)[0] ?? label(parent))?.slice(0, 80);
    }
    if (!layoutWrapper(parent.entry) && under.length < 2) {
      const name = label(parent);
      under.unshift(name ? `${parent.entry.role} ${name}` : parent.entry.role);
    }
  }
  return {
    under: under.length ? under : undefined,
    heading: node.entry.role === "heading" ? undefined : label(heading),
    region: node === region ? undefined : label(region),
    row,
  };
}

function searchRows(rows: IndexedRow[], search: ElementSearch): Candidate[] {
  const query = normalize(search.text);
  const candidates: Candidate[] = [];
  for (const row of rows) {
    const { node } = row;
    const { ref, role, name, text, nearbyText, sharedNearbyText } = node.entry;
    if (!ref || (search.role && search.role !== role)) continue;
    if (!query) {
      candidates.push({ row });
      continue;
    }

    const exact = [name, text, nearbyText, sharedNearbyText].some(
      (part) => normalize(part) === query,
    );
    const own = [name, text, nearbyText, sharedNearbyText, ...rowLabels(node)];
    const related = context(row);
    const score =
      exact &&
      (nearbyText ||
        sharedNearbyText ||
        isControlRole(role) ||
        role === "heading" ||
        role === "link")
        ? 4
        : exact && role !== "paragraph"
          ? 3
          : own.some((part) => normalize(part)?.includes(query))
            ? 2
            : // Context can locate controls/links or structured rows within a section.
              (search.role ||
                  isControlRole(role) ||
                  role === "link" ||
                  role === "row") &&
                [related.heading, related.region, related.row].some((part) =>
                  normalize(part)?.includes(query),
                )
              ? 1
              : 0;
    if (score) candidates.push({ row, score });
  }
  return candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

function overviewRows(rows: IndexedRow[], scope?: ObservationNode) {
  const depths = new Map<ObservationNode, number>();
  const groups: Candidate[][] = [[], [], [], [], []];
  for (const row of rows) {
    const { node } = row;
    const { role, state } = node.entry;
    const depth = (node.parent && depths.get(node.parent)) || 0;
    const collapsed = node !== scope && layoutWrapper(node.entry);
    depths.set(node, collapsed ? depth : depth + 1);
    if (collapsed) continue;
    const group =
      node === scope ||
      isLandmark(node) ||
      (role === "heading" && state.level === 1)
        ? 0
        : role === "link"
          ? 1
          : isControlRole(role)
            ? 2
            : role === "heading"
              ? 3
              : 4;
    groups[group]?.push({ row, depth: Math.min(depth, 5) });
  }
  return groups;
}

export function selectObservation(
  tabId: string,
  observation: Observation,
  generation: "fresh" | "cached",
  scope?: ObservationNode,
  search?: ElementSearch,
) {
  const rows = indexedRows(observation, scope);
  const limit = search ? 12 : 110;
  const bytes = search ? 4200 : 7200;
  const header = {
    tabId,
    snapshotId: observation.id,
    generation,
    scopeRef: scope?.entry.ref,
  };
  const captureLimited = scope ? scope.partial : observation.partial;
  const outputNotice = `Output limit reached. ${search ? searchHint : overviewHint}`;
  const bothNotices = `${captureNotice} ${outputNotice}`;
  const entries: { line: string; semantic: string; row: IndexedRow }[] = [];
  const shownRefs = new Set<string>();
  let outputLimited = false;
  let ambiguousNearby = false;
  let used =
    utf8Length(
      JSON.stringify({
        ...header,
        status: search ? "AMBIGUOUS_TARGET" : undefined,
        truncated: true,
        captureLimited: true,
        outputLimited: true,
        next: `${bothNotices} Shared nearby text does not identify a unique control.`,
      }),
    ) + 1;

  function take(group: Candidate[], count = limit, room = bytes) {
    const maxBytes = Math.min(bytes, used + room);
    let taken = 0;
    for (const { row, depth } of group) {
      const { node } = row;
      const { state, ...entry } = node.entry;
      if (entry.ref && shownRefs.has(entry.ref)) continue;
      const data = {
        ...entry,
        ...(Object.keys(state).length ? { state } : {}),
        ...(search ? context(row) : {}),
      };
      const { ref: _ref, ...semantic } = data;
      const indent = "  ".repeat(depth ?? 0);
      const evidence = indent + JSON.stringify(data);
      const next = !search
        ? undefined
        : entry.role === "heading"
          ? headingHint
          : entry.role === "paragraph" && entry.ref && node.children.length
            ? `Read the inline content with getTextContent(${JSON.stringify({ tabId, snapshotId: observation.id, ref: entry.ref })}).`
            : undefined;
      const line = next ? JSON.stringify({ ...data, next }) : evidence;
      const size = utf8Length(line) + 1;
      if (taken >= count || entries.length >= limit || used + size > maxBytes) {
        outputLimited = true;
        break;
      }
      entries.push({
        line,
        semantic: JSON.stringify([row.order, semantic]),
        row,
      });
      if (entry.ref) shownRefs.add(entry.ref);
      if (entry.sharedNearbyText) ambiguousNearby = true;
      used += size;
      taken++;
    }
  }

  if (search) {
    const matches = searchRows(rows, search);
    if (!matches.length) {
      return toolFailure(
        "NO_MATCH",
        "text/role in this observation",
        scope?.entry.role === "heading"
          ? headingHint
          : captureLimited
            ? `${captureNotice} Follow a relevant authorized link or report what you could not verify.`
            : "Search does not reach linked pages. Follow a relevant authorized link or change the search; refresh only if the page may have changed.",
      );
    }
    take(matches);
  } else {
    const [
      structure = [],
      links = [],
      controls = [],
      headings = [],
      rest = [],
    ] = overviewRows(rows, scope);
    take(structure, 14, 1200);
    take(links, controls.length ? 18 : 28, controls.length ? 1400 : 2400);
    take(
      controls,
      limit,
      headings.length ? Math.max(1100, bytes - used - 1450) : bytes,
    );
    take(headings, 18, 1450);
    take(rest);
    entries.sort((a, b) => a.row.order - b.row.order);
  }

  const truncated = captureLimited || outputLimited;
  const facts = search
    ? []
    : entries.flatMap(({ row: { node } }) =>
        node.entry.role !== "heading" && node.sourceFact
          ? [node.sourceFact]
          : [],
      );
  const next = [
    captureLimited ? captureNotice : "",
    outputLimited ? outputNotice : "",
    ambiguousNearby && search
      ? "Shared nearby text does not identify a unique control."
      : "",
    search && entries.length > 1 && !ambiguousNearby && !truncated
      ? "Choose a candidate only when context distinguishes it."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  return Result.Ok({
    shown: entries.map(({ row }) => row.node),
    facts: facts.slice(0, 24),
    truncated: truncated || facts.length > 24,
    signature: Bun.hash(
      JSON.stringify([
        truncated,
        // Search ranking and generation-specific refs are not new evidence.
        entries
          .toSorted((a, b) => a.row.order - b.row.order)
          .map(({ semantic }) => semantic),
      ]),
    ),
    content: [
      JSON.stringify({
        ...header,
        ...(search
          ? {
              status:
                entries.length > 1 || ambiguousNearby
                  ? "AMBIGUOUS_TARGET"
                  : "MATCH",
            }
          : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(captureLimited ? { captureLimited } : {}),
        ...(outputLimited ? { outputLimited } : {}),
        ...(next ? { next } : {}),
      }),
      ...entries.map(({ line }) => line),
    ].join("\n"),
  });
}
