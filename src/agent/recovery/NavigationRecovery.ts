import type { RecoverySignal } from "./recoverySignals";

type Edge = { from: bigint; to: bigint; label?: string };
type TabTrail = {
  edges: Edge[];
  cycle?: Edge[];
  links?: { route: bigint; snapshotId: string; labels: readonly string[] };
};

export class NavigationRecovery {
  private readonly trails = new Map<string, TabTrail>();

  observe(tabId: string, signal: RecoverySignal, progress: boolean) {
    const trail = this.trails.get(tabId) ?? { edges: [] };
    this.trails.set(tabId, trail);
    if (progress) this.clear(tabId);
    if (signal.whole && signal.live && signal.route !== undefined) {
      trail.links = {
        route: signal.route,
        snapshotId: signal.whole.snapshotId,
        labels: signal.whole.links ?? [],
      };
    }
    if (!signal.transition) return;
    const { from, to } = signal.transition;
    if (from.route === to.route) return;

    const previous = trail.edges.at(-1);
    if (previous && previous.to !== from.route) this.clear(tabId);
    const edge = { from: from.route, to: to.route, label: signal.link };
    trail.edges.push(edge);
    if (trail.edges.length > 8) trail.edges.shift();
    if (trail.cycle) {
      if (trail.cycle.some((item) => sameEdge(item, edge))) return;
      this.clear(tabId);
      return "escaped";
    }
    for (let length = 2; length <= 4; length++) {
      if (trail.edges.length < length * 2) break;
      const recent = trail.edges.slice(-length);
      if (recent[0]?.from !== edge.to) continue;
      const prior = trail.edges.slice(-length * 2, -length);
      if (!prior.every((item, index) => sameEdge(item, recent[index])))
        continue;
      trail.cycle = recent;
      return "recurrent";
    }
  }

  clear(tabId: string) {
    const trail = this.trails.get(tabId);
    if (!trail) return;
    trail.edges = [];
    trail.cycle = undefined;
  }

  branches(tabId: string, route?: bigint, snapshotId?: string) {
    const trail = this.trails.get(tabId);
    if (!trail?.cycle || route === undefined) return;
    const tried = [
      ...new Set(
        trail.cycle.flatMap((edge) =>
          edge.from === route && edge.label ? [edge.label] : [],
        ),
      ),
    ];
    const links = trail.links;
    const alternatives =
      links?.route === route && links.snapshotId === snapshotId && tried.length
        ? [...new Set(links.labels)]
            .filter((label) => !tried.includes(label))
            .slice(0, 5)
        : [];
    if (tried.length || alternatives.length)
      return { tabId, tried, alternatives };
  }
}

function sameEdge(a: Edge, b: Edge | undefined) {
  return !!b && a.from === b.from && a.to === b.to;
}
