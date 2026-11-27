import type { Frame, Locator, Page } from "playwright";
import z from "zod";
import { browserDebug, browserDebugEnabled } from "@/core/browserDebug";
import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import { projectElement } from "./elementProjection";
import {
  type Entry,
  indexedRows,
  indexObservation,
  type ObservationNode as Node,
  type Observation,
} from "./observationIndex";
import { isControlRole, selectObservation } from "./observationRendering";

export { elementSearchKey } from "./observationRendering";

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

export function observationHeading(
  observation: Observation,
): string | undefined {
  if (!observation.wholePage) return;
  for (const { node } of indexedRows(observation)) {
    const {
      role,
      name,
      state: { level },
    } = node.entry;
    if (role === "heading" && level === 1 && name?.trim())
      return name.trim().slice(0, 80);
  }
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

  render(...args: Parameters<typeof selectObservation>) {
    const [, observation] = args;
    const result = selectObservation(...args);
    if (result.ok) {
      for (const node of result.value.shown) {
        if (node.entry.ref) observation.issued.set(node.entry.ref, node);
      }
    }
    return result;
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
      partial: tree.partial,
      index: indexObservation(tree.roots),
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
    const candidates: {
      node: Node;
      name?: string;
      sourceRole?: string;
      nearby?: boolean;
    }[] = [];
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
          isControlRole(role) ||
          name ||
          text ||
          children?.slice(0, 64).some((child) => typeof child === "string"))
      ) {
        candidates.push({
          node,
          name,
          sourceRole,
          nearby: isControlRole(role) && !name,
        });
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
        candidates
          .slice(i, i + 16)
          .map(async ({ node, name, sourceRole, nearby }) => {
            const { entry } = node;
            if (!entry.ref) return;
            const result = await Result.fromPromise(
              page
                .getByRef(entry.ref)
                .evaluate(
                  projectElement,
                  { mode: "label", sourceRole, nearby } as const,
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
            entry.nearbyText = result.value.nearbyText;
            entry.sharedNearbyText = result.value.sharedNearbyText;
            node.sourceFact = result.value.sourceFact;
          }),
      );
    }

    return { roots, partial };
  }
}

export function sourceHeading(observation: Observation): string | undefined {
  for (const { node } of indexedRows(observation)) {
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
