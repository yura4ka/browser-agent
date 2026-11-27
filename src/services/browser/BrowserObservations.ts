import type { Frame, Locator, Page } from "playwright";
import z from "zod";
import { browserDebug, browserDebugEnabled } from "@/core/browserDebug";
import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import { projectElement, utf8Length } from "./elementProjection";
import type { SourceFact } from "./evidence";
import type { ElementSearch } from "./types";

const storedNodeLimit = 600;
const storedDepthLimit = 40;
const headingScopeHint =
  "A heading ref scopes to the heading itself, not the content that follows it. To find a value there, use findElements on this snapshot with the requested field label as text and omit scopeRef.";

const ariaNode = z.object({
  role: z.string().max(40),
  ref: z
    .string()
    .regex(/^(?:f\d+)?e\d+$/)
    .optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  children: z.custom<unknown[]>(Array.isArray).optional(),
  checked: z.union([z.boolean(), z.literal("mixed")]).optional(),
  disabled: z.boolean().optional(),
  expanded: z.boolean().optional(),
  active: z.boolean().optional(),
  invalid: z.boolean().optional(),
  level: z.number().int().min(1).max(99).optional(),
  pressed: z.union([z.boolean(), z.literal("mixed")]).optional(),
  selected: z.boolean().optional(),
});

type Entry = {
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  state: Record<string, boolean | string | number>;
};

type Node = {
  entry: Entry;
  parent?: Node;
  depth: number;
  children: Node[];
  partial: boolean;
  sourceFact?: SourceFact;
};

type Observation = {
  id: string;
  sessionId: string;
  wholePage: boolean;
  roots: Node[];
  partial: boolean;
  issued: Map<string, Node>;
};

export function observationHeading(
  observation: Observation,
): string | undefined {
  if (!observation.wholePage) return;
  for (const { node } of walk(observation.roots, storedDepthLimit, false)) {
    const {
      role,
      name,
      state: { level },
    } = node.entry;
    if (role === "heading" && level === 1 && name?.trim())
      return name.trim().slice(0, 80);
  }
}

function normalizedSearchText(text?: string) {
  return text?.trim().replace(/\s+/g, " ").toLowerCase() || undefined;
}

export function elementSearchKey(search: ElementSearch): string {
  return JSON.stringify([
    search.scopeRef ?? null,
    search.role ?? null,
    normalizedSearchText(search.text) ?? null,
  ]);
}

type PageState = {
  queue: Promise<void>;
  revision: number;
  documentId: number;
  tabId?: string;
  observation?: Observation;
};

type InvalidationReason =
  | "snapshot-start"
  | "navigation-start"
  | "reload-start"
  | "frame-navigated"
  | "page-closed"
  | "access-revoked"
  | "access-denied";

export function staleRef(target = "snapshotId/ref") {
  return toolFailure(
    "STALE_REF",
    target,
    "Refresh the affected tab with getAriaSnapshot, then choose a returned ref.",
  );
}

export class BrowserObservations {
  private readonly pages = new WeakMap<Page, PageState>();

  private state(page: Page): PageState {
    const existing = this.pages.get(page);
    if (existing) return existing;

    const state = { queue: Promise.resolve(), revision: 0, documentId: 0 };
    this.pages.set(page, state);

    // Keep URL comparisons local; never write addresses or parameters to logs.
    const frameUrls = new WeakMap<Frame, string>();
    if (browserDebugEnabled()) {
      for (const frame of page.frames()) frameUrls.set(frame, frame.url());
      page.on("frameattached", (frame) => frameUrls.set(frame, frame.url()));
    }
    page.on("framenavigated", (frame) => {
      const main = frame === page.mainFrame();
      if (!browserDebugEnabled()) {
        if (main) this.invalidate(page, "frame-navigated");
        return;
      }
      const previous = frameUrls.get(frame);
      const current = frame.url();
      frameUrls.set(frame, current);
      const change = {
        frame: main ? "main" : "subframe",
        urlChanged: previous === undefined ? undefined : previous !== current,
        queryOnly:
          previous === undefined ? undefined : queryOnly(previous, current),
      };
      if (main) {
        this.invalidate(page, "frame-navigated", change);
        return;
      }
      browserDebug("observation.frame-ignored", {
        tabId: this.pages.get(page)?.tabId,
        reason: "frame-navigated",
        ...change,
      });
    });
    page.once("close", () => this.invalidate(page, "page-closed"));

    return state;
  }

  async run<T>(
    page: Page,
    tabId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const state = this.state(page);
    state.tabId = tabId;
    const result = state.queue.then(operation);
    state.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  invalidate(
    page: Page,
    reason: InvalidationReason,
    fields?: Record<string, unknown>,
  ): void {
    const state = this.pages.get(page);
    if (!state) return;
    state.revision++;
    if (reason === "frame-navigated") state.documentId++;
    browserDebug("observation.invalidated", {
      tabId: state.tabId,
      reason,
      revision: state.revision,
      snapshotId: state.observation?.id,
      ...fields,
    });
    state.observation = undefined;
  }

  revision(page: Page): number {
    return this.state(page).revision;
  }

  documentId(page: Page): number {
    return this.state(page).documentId;
  }

  latest(page: Page, sessionId: string): Observation | undefined {
    const observation = this.state(page).observation;
    return observation?.sessionId === sessionId ? observation : undefined;
  }

  async capture(
    page: Page,
    sessionId: string,
    scope?: Locator,
  ): Promise<Result<Observation>> {
    const state = this.state(page);
    this.invalidate(page, "snapshot-start");

    const revision = state.revision;
    const snapshot = await Result.fromPromise(
      (scope ?? page).ariaSnapshotJSON({ mode: "ai", timeout: 5000 }),
    );

    if (state.revision !== revision || page.isClosed()) {
      browserDebug("snapshot.interrupted", {
        tabId: state.tabId,
        stage: "capture",
        revision,
        currentRevision: state.revision,
        closed: page.isClosed(),
      });
      return staleRef("tab document");
    }

    if (Result.isErr(snapshot) || !Array.isArray(snapshot.value)) {
      return toolFailure(
        "BROWSER_ERROR",
        "tab observation",
        "Try observing the affected tab again or check listTabs.",
      );
    }

    const tree = await this.normalize(
      page,
      snapshot.value,
      () => state.revision === revision,
    );

    if (state.revision !== revision || page.isClosed()) {
      browserDebug("snapshot.interrupted", {
        tabId: state.tabId,
        stage: "normalize",
        revision,
        currentRevision: state.revision,
        closed: page.isClosed(),
      });
      return staleRef("tab document");
    }

    const observation = {
      ...tree,
      id: `s-${crypto.randomUUID()}`,
      sessionId,
      wholePage: !scope,
      issued: new Map<string, Node>(),
    };

    state.observation = observation;
    browserDebug("snapshot.captured", {
      tabId: state.tabId,
      revision,
      snapshotId: observation.id,
      wholePage: observation.wholePage,
    });

    return Result.Ok(observation);
  }

  private async normalize(
    page: Page,
    raw: unknown[],
    isCurrent: () => boolean,
  ) {
    const roots: Node[] = [];
    const candidates: { node: Node; name?: string; sourceRole?: string }[] = [];
    const queue: { raw: unknown; parent?: Node }[] = [];
    let partial = false;

    function enqueue(children: unknown[], parent?: Node) {
      const room = Math.max(0, storedNodeLimit - queue.length);

      if (children.length > room) {
        partial = true;
        for (let node = parent; node && !node.partial; node = node.parent)
          node.partial = true;
      }

      for (let index = 0; index < Math.min(room, children.length); index++)
        queue.push({ raw: children[index], parent });
    }

    enqueue(raw);

    for (const { raw, parent } of queue) {
      const parsed = ariaNode.safeParse(raw);
      if (!parsed.success) continue;

      const { role, ref, name, text, children, ...state } = parsed.data;
      // Playwright nests each subframe's snapshot under its iframe node.
      // Keep the iframe and all of its descendants out of the ref inventory.
      if (role === "iframe") continue;
      const entry: Entry = { role, ref, state };
      const node: Node = {
        entry,
        parent,
        depth: (parent?.depth ?? 0) + 1,
        children: [],
        partial: false,
      };

      (parent?.children ?? roots).push(node);

      const sourceRole = ["paragraph", "term", "row", "heading"].includes(role)
        ? role
        : undefined;
      if (
        ref &&
        (sourceRole ||
          name ||
          text ||
          children?.slice(0, 64).some((child) => typeof child === "string"))
      ) {
        candidates.push({ node, name, sourceRole });
      } else if (!ref && role === "option" && name) {
        entry.name = name.slice(0, 200);
      }

      if (!children?.length) continue;

      if (node.depth >= storedDepthLimit) {
        partial = true;
        for (
          let ancestor: Node | undefined = node;
          ancestor && !ancestor.partial;
          ancestor = ancestor.parent
        )
          ancestor.partial = true;
        continue;
      }
      enqueue(children, node);
    }

    for (let i = 0; i < candidates.length && isCurrent(); i += 16) {
      await Promise.all(
        candidates.slice(i, i + 16).map(async ({ node, name, sourceRole }) => {
          const { entry } = node;
          if (!entry.ref) return;
          const result = await Result.fromPromise(
            page
              .getByRef(entry.ref)
              .evaluate(
                projectElement,
                { mode: "label", sourceRole } as const,
                {
                  timeout: 300,
                },
              ),
          );
          if (
            !result.ok ||
            !result.value ||
            result.value.allowName === undefined ||
            result.value.text === undefined
          )
            return;
          if (result.value.allowName && name) entry.name = name.slice(0, 200);
          const text = result.value.text.replace(/\s+/g, " ").slice(0, 200);
          if (text && text !== entry.name) entry.text = text;
          node.sourceFact = result.value.sourceFact;
        }),
      );
    }

    return { roots, partial };
  }
}

export function sourceHeading(observation: Observation): string | undefined {
  for (const { node } of walk(observation.roots, storedDepthLimit, false)) {
    const {
      role,
      state: { level },
    } = node.entry;
    if (
      role === "heading" &&
      level === 1 &&
      node.sourceFact?.kind === "paragraph"
    )
      return node.sourceFact.text;
  }
}

function queryOnly(previous: string, current: string): boolean | undefined {
  const before = URL.parse(previous);
  const after = URL.parse(current);
  if (!before || !after) return undefined;
  if (before.href === after.href) return false;
  before.search = "";
  after.search = "";
  return before.href === after.href;
}

function isLayoutWrapper({ role, name, text, state }: Entry): boolean {
  return role === "generic" && !name && !text && !Object.keys(state).length;
}

function* walk(
  roots: Node[],
  maxDepth: number,
  collapseWrappers: boolean,
  scope?: Node,
  depth = 0,
): Generator<{ node: Node; depth: number }> {
  for (const node of roots) {
    const collapsed =
      collapseWrappers && node !== scope && isLayoutWrapper(node.entry);
    if (!collapsed) yield { node, depth };
    const childDepth = collapsed ? depth : depth + 1;
    if (childDepth < maxDepth)
      yield* walk(node.children, maxDepth, collapseWrappers, scope, childDepth);
  }
}

function searchContext(node: Node): string[] {
  const parents: string[] = [];
  for (
    let parent = node.parent;
    parent && parents.length < 2;
    parent = parent.parent
  ) {
    if (isLayoutWrapper(parent.entry)) continue;
    const { role, name } = parent.entry;
    parents.unshift(name ? `${role} ${name.slice(0, 64)}` : role);
  }
  return parents;
}

export function renderObservation(
  tabId: string,
  observation: Observation,
  generation: "fresh" | "cached",
  scope?: Node,
  search?: ElementSearch,
): Result<{
  content: string;
  signature: bigint;
  facts: SourceFact[];
  truncated: boolean;
}> {
  const roots = scope ? [scope] : observation.roots;
  const limit = search ? 12 : 110;
  const bytes = search ? 4200 : 7200;
  const maxDepth = search ? storedDepthLimit : 6;
  const query = normalizedSearchText(search?.text);
  const header = {
    tabId,
    snapshotId: observation.id,
    generation,
    ...(scope ? { scopeRef: scope.entry.ref } : {}),
  };
  const entries: { line: string; evidence: string }[] = [];
  const shown: Node[] = [];
  const captureLimited = scope ? scope.partial : observation.partial;
  const captureNotice =
    "Capture limit reached; uncaptured entries cannot be searched.";
  const outputHint = search
    ? "Read a relevant match with getTextContent, or narrow by text, role, or container."
    : "Use findElements on this snapshot by field label or role, or scope to a relevant container. Do not scroll to recover omitted entries.";
  const outputNotice = `Output limit reached. ${outputHint}`;
  let outputLimited = false;
  let used =
    utf8Length(
      JSON.stringify({
        ...header,
        ...(search ? { status: "AMBIGUOUS_TARGET" } : {}),
        truncated: true,
        next: captureLimited
          ? `${captureNotice} ${outputNotice}`
          : outputNotice,
      }),
    ) + 1;

  for (const { node, depth } of walk(roots, maxDepth, !search, scope)) {
    const { state, ...entry } = node.entry;

    if (
      search &&
      (!entry.ref ||
        (search.role && entry.role !== search.role) ||
        (query &&
          ![entry.name, entry.text].some((value) =>
            value?.toLowerCase().includes(query),
          )))
    )
      continue;

    if (!search && node.children.length && depth + 1 >= maxDepth)
      outputLimited = true;

    const under = search ? searchContext(node) : [];
    const row = {
      ...entry,
      ...(Object.keys(state).length ? { state } : {}),
      ...(under.length ? { under } : {}),
    };
    const evidence = (search ? "" : "  ".repeat(depth)) + JSON.stringify(row);
    let next: string | undefined;
    if (search && entry.role === "heading") {
      next = headingScopeHint;
    } else if (
      search &&
      entry.role === "paragraph" &&
      entry.ref &&
      node.children.length
    ) {
      next = `This match has inline content not shown here. If it is relevant, read it with getTextContent(${JSON.stringify({ tabId, snapshotId: observation.id, ref: entry.ref })}).`;
    }
    const line = next ? JSON.stringify({ ...row, next }) : evidence;

    const size = utf8Length(line) + 1;

    if (entries.length >= limit || used + size > bytes) {
      outputLimited = true;
      break;
    }

    used += size;
    entries.push({ line, evidence });
    shown.push(node);
  }

  if (search && !entries.length) {
    if (scope?.entry.role === "heading") {
      return toolFailure(
        "NO_MATCH",
        "text/role in this observation",
        headingScopeHint,
      );
    }
    return toolFailure(
      "NO_MATCH",
      "text/role in this observation",
      captureLimited
        ? `${captureNotice} Follow a relevant authorized route to the content or report what you could not verify.`
        : outputLimited
          ? "Output limit reached. Narrow the text, role, or container scope."
          : "This search does not look behind links. Use the current snapshot to follow a relevant authorized link or change the search; refresh only if the page may have changed.",
    );
  }

  for (const node of shown) {
    if (node.entry.ref) observation.issued.set(node.entry.ref, node);
  }

  const truncated = captureLimited || outputLimited;
  const facts = search
    ? []
    : shown.flatMap(({ entry, sourceFact }) =>
        entry.role !== "heading" && sourceFact ? [sourceFact] : [],
      );
  const next = captureLimited
    ? outputLimited
      ? `${captureNotice} ${outputNotice}`
      : `${captureNotice} Use captured matches if relevant; otherwise report what you could not verify.`
    : outputLimited
      ? outputNotice
      : search && entries.length > 1
        ? "Choose a candidate only when context distinguishes it."
        : undefined;

  return Result.Ok({
    facts: facts.slice(0, 24),
    truncated: truncated || facts.length > 24,
    // Snapshot IDs, generation, and query arguments do not change the evidence.
    signature: Bun.hash(
      JSON.stringify([truncated, entries.map(({ evidence }) => evidence)]),
    ),
    content: [
      JSON.stringify({
        ...header,
        ...(search
          ? { status: entries.length > 1 ? "AMBIGUOUS_TARGET" : "MATCH" }
          : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(next ? { next } : {}),
      }),
      ...entries.map(({ line }) => line),
    ].join("\n"),
  });
}
