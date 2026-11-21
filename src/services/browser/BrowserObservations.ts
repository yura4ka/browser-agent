import type { Locator, Page } from "playwright";
import z from "zod";
import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import { projectElement, utf8Length } from "./elementProjection";
import type { ElementSearch } from "./types";

const storedNodeLimit = 600;
const storedDepthLimit = 40;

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
  path: string;
  depth: number;
  children: Node[];
  partial: boolean;
};

type Observation = {
  id: string;
  sessionId: string;
  wholePage: boolean;
  roots: Node[];
  partial: boolean;
  issued: Map<string, Node>;
};

type PageState = {
  queue: Promise<void>;
  revision: number;
  observation?: Observation;
};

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

    const state = { queue: Promise.resolve(), revision: 0 };
    this.pages.set(page, state);

    page.on("framenavigated", () => this.invalidate(page));
    page.on("framedetached", () => this.invalidate(page));
    page.once("close", () => this.invalidate(page));

    return state;
  }

  async run<T>(page: Page, operation: () => Promise<T>): Promise<T> {
    const state = this.state(page);
    const result = state.queue.then(operation);
    state.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  invalidate(page: Page): void {
    const state = this.pages.get(page);
    if (!state) return;
    state.revision++;
    state.observation = undefined;
  }

  revision(page: Page): number {
    return this.state(page).revision;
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
    this.invalidate(page);

    const revision = state.revision;
    const snapshot = await Result.fromPromise(
      (scope ?? page).ariaSnapshotJSON({ mode: "ai", timeout: 5000 }),
    );

    if (state.revision !== revision || page.isClosed())
      return staleRef("tab document");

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

    if (state.revision !== revision || page.isClosed())
      return staleRef("tab document");

    const observation = {
      ...tree,
      id: `s-${crypto.randomUUID()}`,
      sessionId,
      wholePage: !scope,
      issued: new Map<string, Node>(),
    };

    state.observation = observation;

    return Result.Ok(observation);
  }

  private async normalize(
    page: Page,
    raw: unknown[],
    isCurrent: () => boolean,
  ) {
    const roots: Node[] = [];
    const candidates: { entry: Entry; name?: string }[] = [];
    const queue: { raw: unknown; parent?: Node; index: number }[] = [];
    let partial = false;

    function enqueue(children: unknown[], parent?: Node) {
      const room = Math.max(0, storedNodeLimit - queue.length);

      if (children.length > room) {
        partial = true;
        for (let node = parent; node && !node.partial; node = node.parent)
          node.partial = true;
      }

      for (let index = 0; index < Math.min(room, children.length); index++) 
        queue.push({ raw: children[index], parent, index });
    }

    enqueue(raw);

    for (const { raw, parent, index } of queue) {
      const parsed = ariaNode.safeParse(raw);
      if (!parsed.success) continue;

      const { role, ref, name, text, children, ...state } = parsed.data;
      const entry: Entry = { role, ref, state };
      const path = parent ? `${parent.path}.${index + 1}` : `${index + 1}`;
      const node = {
        entry,
        path,
        parent,
        depth: (parent?.depth ?? 0) + 1,
        children: [],
        partial: false,
      };

      (parent?.children ?? roots).push(node);

      if (
        ref &&
        (name ||
          text ||
          children?.slice(0, 64).some((child) => typeof child === "string"))
      ) {
        candidates.push({ entry, name });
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
        candidates.slice(i, i + 16).map(async ({ entry, name }) => {
          if (!entry.ref) return;
          const result = await Result.fromPromise(
            page
              .getByRef(entry.ref)
              .evaluate(projectElement, { mode: "label" } as const, {
                timeout: 300,
              }),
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
        }),
      );
    }

    return { roots, partial };
  }
}

function* walk(roots: Node[], maxDepth: number, depth = 1): Generator<Node> {
  for (const node of roots) {
    yield node;
    if (depth < maxDepth) yield* walk(node.children, maxDepth, depth + 1);
  }
}

export function renderObservation(
  tabId: string,
  observation: Observation,
  scope?: Node,
  search?: ElementSearch,
): Result<string> {
  const roots = scope ? [scope] : observation.roots;
  const limit = search ? 12 : 110;
  const bytes = search ? 4200 : 7200;
  const maxDepth = search ? storedDepthLimit : 6;
  const query = search?.text?.trim().replace(/\s+/g, " ").toLowerCase();
  const header = { tabId, snapshotId: observation.id };
  const entries: string[] = [];
  const shown: Node[] = [];
  let truncated = scope ? scope.partial : observation.partial;
  let used = utf8Length(JSON.stringify(header)) + 200;

  for (const node of walk(roots, maxDepth)) {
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

    if (
      !search &&
      node.children.length &&
      node.depth - (scope?.depth ?? 1) + 1 >= maxDepth
    )
      truncated = true;

    const parentContext: string[] = [];

    for (
      let parent = node.parent;
      parent && parentContext.length < 2;
      parent = parent.parent
    ) {
      parentContext.unshift(
        parent.entry.role +
          (parent.entry.name ? ` ${parent.entry.name.slice(0, 64)}` : ""),
      );
    }

    const line = JSON.stringify({
      path: node.path,
      ...entry,
      ...(Object.keys(state).length ? { state } : {}),
      ...(parentContext.length ? { under: parentContext } : {}),
    });

    const size = utf8Length(line) + 1;

    if (entries.length >= limit || used + size > bytes) {
      truncated = true;
      break;
    }

    used += size;
    entries.push(line);
    shown.push(node);
  }

  if (search && !entries.length) {
    return toolFailure(
      "NO_MATCH",
      "text/role in this observation",
      truncated
        ? "The view is incomplete. Scope to a relevant returned container or refresh and try a narrower area."
        : "Broaden the search, change scope, or refresh the tab if the page changed.",
    );
  }

  for (const node of shown) {
    if (node.entry.ref) observation.issued.set(node.entry.ref, node);
  }
  
  return Result.Ok(
    [
      JSON.stringify({
        ...header,
        ...(search
          ? { status: entries.length > 1 ? "AMBIGUOUS_TARGET" : "MATCH" }
          : {}),
        ...(truncated
          ? {
              truncated: true,
              next: "Scope to a returned container or narrow the search.",
            }
          : search && entries.length > 1
            ? { next: "Choose a candidate only when context distinguishes it." }
            : {}),
      }),
      ...entries,
    ].join("\n"),
  );
}
