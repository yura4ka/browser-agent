import type { SourceFact } from "./evidence";

const landmarks = new Set([
  "banner",
  "complementary",
  "contentinfo",
  "form",
  "main",
  "navigation",
  "region",
  "search",
]);

export type Entry = {
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  nearbyText?: string;
  sharedNearbyText?: string;
  state: { level?: number } & Record<string, boolean | string | number>;
};

export type ObservationNode = {
  entry: Entry;
  parent?: ObservationNode;
  depth: number;
  children: ObservationNode[];
  partial: boolean;
  sourceFact?: SourceFact;
};

type IndexRow = {
  node: ObservationNode;
  order: number;
  end: number;
  region?: ObservationNode;
  heading?: ObservationNode;
};

export type Observation = {
  id: string;
  sessionId: string;
  wholePage: boolean;
  partial: boolean;
  index: ReturnType<typeof indexObservation>;
  issued: Map<string, ObservationNode>;
};

export const isLandmark = (node: ObservationNode) =>
  landmarks.has(node.entry.role);

export function indexObservation(roots: ObservationNode[]) {
  const rows: IndexRow[] = [];
  const byNode = new Map<ObservationNode, IndexRow>();
  const headings = new Map<ObservationNode | undefined, ObservationNode>();

  function visit(node: ObservationNode, parentRegion?: ObservationNode) {
    const region = isLandmark(node) ? node : parentRegion;
    const row = {
      node,
      order: rows.length,
      end: 0,
      region,
      heading: headings.get(region),
    };
    rows.push(row);
    byNode.set(node, row);
    if (node.entry.role === "heading") headings.set(region, node);
    for (const child of node.children) visit(child, region);
    row.end = rows.length;
  }

  for (const root of roots) visit(root);
  return { rows, byNode };
}

export function indexedRows(observation: Observation, scope?: ObservationNode) {
  const { rows, byNode } = observation.index;
  const range = scope && byNode.get(scope);
  return range ? rows.slice(range.order, range.end) : rows;
}

export function recoveryTarget(
  observation: Observation,
  node: ObservationNode,
) {
  const row = observation.index.byNode.get(node);
  const { role, name, nearbyText } = node.entry;
  return Bun.hash(JSON.stringify([role, name, nearbyText, row?.order]));
}

export function sectionRange(
  observation: Observation,
  heading: ObservationNode,
) {
  const row = observation.index.byNode.get(heading);
  const level = heading.entry.state.level;
  if (!row || heading.entry.role !== "heading" || typeof level !== "number")
    return;
  // A partial capture might have omitted a heading or landmark between two
  // retained rows. An unbounded scoped capture likewise cannot prove an end.
  if (row.region ? row.region.partial : observation.partial) return;
  const regionRef = row.region?.entry.ref;
  if (row.region && !regionRef) return;
  const boundary = indexedRows(observation, row.region).find(
    ({ order, node, region }) =>
      order >= row.end &&
      region === row.region &&
      node.entry.role === "heading" &&
      typeof node.entry.state.level === "number" &&
      node.entry.state.level <= level,
  )?.node;
  if (boundary && !boundary.entry.ref) return;
  if (!boundary && !regionRef && !observation.wholePage) return;
  return { level, regionRef, boundaryRef: boundary?.entry.ref };
}
