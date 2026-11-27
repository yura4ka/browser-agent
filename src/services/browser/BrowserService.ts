import { type ElementHandle, errors, type Page } from "playwright";
import { browserDebug } from "@/core/browserDebug";
import { Result } from "@/core/Result";
import { ToolFailure, toolFailure } from "@/core/toolFailure";
import {
  BrowserObservations,
  observationHeading,
  sourceHeading,
  staleRef,
} from "./BrowserObservations";
import { BrowserPolicy } from "./BrowserPolicy";
import { BrowserRuntime } from "./BrowserRuntime";
import {
  inspectElement,
  readElementState,
  readSectionText,
  readVisibleText,
} from "./elementProjection";
import type {
  DocumentIdentity,
  ObservationState,
  ReportBrowserEvidence,
} from "./evidence";
import {
  type Entry,
  type Observation,
  type ObservationNode,
  recoveryTarget,
  sectionRange,
} from "./observationIndex";
import { elementSearchKey } from "./observationRendering";
import { TabAccessStore } from "./TabAccessStore";
import { TabRegistry } from "./TabRegistry";
import type {
  BrowserSelectOption,
  BrowserSessionContext,
  BrowserTab,
  ElementSearch,
  ElementTarget,
  ObservationTarget,
  PageScreenshotOptions,
  TabInfo,
  TextReadTarget,
} from "./types";

function recoveryLinkLabel({ role, name }: Entry): string | undefined {
  const label = name?.trim().replace(/\s+/g, " ").slice(0, 80);
  if (role === "link" && label && !/[/\\?=&%]/.test(label)) return label;
}

export class BrowserService {
  private readonly observations = new BrowserObservations();
  private readonly policy: BrowserPolicy;

  constructor(
    private readonly runtime = new BrowserRuntime(),
    private readonly registry = new TabRegistry(),
    private readonly accessStore = new TabAccessStore(),
    policy?: BrowserPolicy,
  ) {
    this.policy = policy ?? new BrowserPolicy(this.accessStore);
  }

  async createTab(
    session: BrowserSessionContext,
    url: string,
    report?: ReportBrowserEvidence,
  ): Promise<Result<string>> {
    const policy = this.policy.canOpenUrl(session, url);
    if (!policy.ok) return policy;

    const created = await this.runtime.createPage();
    if (!created.ok) return created;

    const page = created.value;
    const tab = this.registry.createAgentTab(page, session.sessionId);

    if (!tab.ok) {
      await page.close().catch(() => undefined);
      return tab;
    }

    return this.observations.run(page, tab.value.id, async () => {
      const navigation = await Result.fromPromise(page.goto(url));
      if (!navigation.ok) {
        await page.close().catch(() => undefined);
        return toolFailure(
          "BROWSER_ERROR",
          "new tab",
          "Check the allowed URL or use listTabs to choose another tab.",
        );
      }

      report?.({
        purpose: "navigation",
        tabId: tab.value.id,
        revision: this.observations.revision(page),
        destination: new URL(url).href,
      });

      return Result.Ok(tab.value.id);
    });
  }

  async listTabs(session: BrowserSessionContext): Promise<Result<TabInfo[]>> {
    this.syncState();

    const tabs: TabInfo[] = [];

    for (const tab of this.registry.listAll()) {
      if (!this.policy.canAccessTab(session, tab).ok) continue;

      if (!this.policy.canAccessTab(session, tab).ok || tab.page.isClosed())
        continue;

      const title = await Result.fromPromise(tab.page.title());
      tabs.push({
        id: tab.id,
        url: tab.page.url(),
        title: title.ok ? title.value : "[title unavailable]",
        origin: tab.origin,
      });
    }

    return Result.Ok(tabs);
  }

  async navigateTab(
    session: BrowserSessionContext,
    tabId: string,
    url: string,
    report?: ReportBrowserEvidence,
  ) {
    const policy = this.policy.canOpenUrl(session, url);
    if (!policy.ok) return policy;

    return this.changeDocument(
      session,
      tabId,
      (page) => page.goto(url),
      report,
      url,
    );
  }

  async reloadTab(session: BrowserSessionContext, tabId: string) {
    return this.changeDocument(session, tabId, (page) => page.reload());
  }

  private async changeDocument(
    session: BrowserSessionContext,
    tabId: string,
    change: (page: Page) => Promise<unknown>,
    report?: ReportBrowserEvidence,
    destination?: string,
  ) {
    return this.withTab(session, tabId, async (tab) => {
      const from = this.documentIdentity(tab.page);
      this.observations.invalidate(
        tab.page,
        destination ? "navigation-start" : "reload-start",
      );
      const result = await Result.fromPromise(change(tab.page));

      const to = this.documentIdentity(tab.page);
      if (
        destination &&
        result.ok &&
        this.policy.canAccessTab(session, tab).ok
      ) {
        report?.({
          purpose: "navigation",
          tabId,
          revision: this.observations.revision(tab.page),
          destination: new URL(destination).href,
          transition: from.id !== to.id ? { from, to } : undefined,
        });
      }

      if (result.ok) return Result.Ok(undefined);
      browserDebug("navigation.uncertain", {
        tabId,
        action: destination ? "navigate" : "reload",
        revision: this.observations.revision(tab.page),
        timeout: result.error instanceof errors.TimeoutError,
        closed: tab.page.isClosed(),
      });
      return toolFailure(
        "ACTION_UNCERTAIN",
        "tab navigation",
        "Observe the affected tab and verify the current page before retrying.",
      );
    });
  }

  async scrollTab(
    session: BrowserSessionContext,
    input: { tabId: string; deltaX?: number; deltaY?: number },
  ) {
    return this.withTab(session, input.tabId, async ({ page }) => {
      const result = await Result.fromPromise(
        page.mouse.wheel(input.deltaX ?? 0, input.deltaY ?? 0),
      );
      return result.ok
        ? Result.Ok(undefined)
        : toolFailure(
            "ACTION_UNCERTAIN",
            "tab scroll",
            "Observe the affected tab before retrying.",
          );
    });
  }

  async getAriaSnapshot(
    session: BrowserSessionContext,
    input: ObservationTarget,
    report?: ReportBrowserEvidence,
  ) {
    return this.observe(session, input, report);
  }

  async findElements(
    session: BrowserSessionContext,
    input: ElementSearch,
    report?: ReportBrowserEvidence,
  ) {
    return this.observe(session, input, report, input);
  }

  private async observe(
    session: BrowserSessionContext,
    input: ObservationTarget | ElementSearch,
    report?: ReportBrowserEvidence,
    search?: ElementSearch,
  ) {
    return this.withTab(session, input.tabId, async (tab) => {
      const { page } = tab;
      const latest = this.observations.latest(page, session.sessionId);

      const render = (
        observation: Observation,
        generation: "fresh" | "cached",
        scope?: ObservationNode,
      ) => {
        const result = this.observations.render(
          tab.id,
          observation,
          generation,
          scope,
          search,
        );
        if (!result.ok) {
          if (
            search &&
            result.error instanceof ToolFailure &&
            result.error.kind === "NO_MATCH"
          ) {
            report?.({
              purpose: "search-miss",
              tabId: tab.id,
              revision: this.observations.revision(page),
              snapshotId: observation.id,
              document: this.documentIdentity(page),
              queryKey: elementSearchKey(search),
            });
          }
          return result;
        }

        report?.({
          ...(search
            ? { purpose: "search", queryKey: elementSearchKey(search) }
            : {
                purpose: "snapshot",
                source: {
                  kind:
                    observation.wholePage && !scope ? "overview" : "focused",
                  documentId: this.observations.documentId(page),
                  routeKey: Bun.hash(page.url()),
                  heading:
                    scope?.entry.role === "heading" &&
                    scope.sourceFact?.kind === "paragraph"
                      ? scope.sourceFact.text
                      : sourceHeading(observation),
                  facts: result.value.facts,
                  truncated: result.value.truncated,
                },
                links:
                  !scope && observation.wholePage
                    ? result.value.shown
                        .flatMap(({ entry }) => {
                          const label = recoveryLinkLabel(entry);
                          return label ? [label] : [];
                        })
                        .slice(0, 12)
                    : undefined,
              }),
          tabId: tab.id,
          revision: this.observations.revision(page),
          snapshotId: observation.id,
          document: this.documentIdentity(page),
          generation,
          wholePage: observation.wholePage && !scope,
          documentUrl: page.url(),
          signature: result.value.signature,
          heading:
            !search && !scope ? observationHeading(observation) : undefined,
        });
        return Result.Ok(result.value.content);
      };

      if (input.snapshotId && latest?.id !== input.snapshotId)
        return staleRef();

      if (input.scopeRef) {
        const scope = latest?.issued.get(input.scopeRef);
        if (!latest || !scope) return staleRef("scopeRef");

        const revision = this.observations.revision(page);
        const locator = page.getByRef(input.scopeRef);
        const resolved = await Result.fromPromise(locator.count());
        const access = this.policy.canAccessTab(session, tab);
        if (!access.ok) return access;

        if (
          revision !== this.observations.revision(page) ||
          (resolved.ok && resolved.value !== 1)
        ) {
          return staleRef("scopeRef");
        }

        if (!resolved.ok) {
          return toolFailure(
            "BROWSER_ERROR",
            "scopeRef",
            "Refresh the affected tab before choosing a scope.",
          );
        }

        if (!scope.partial) return render(latest, "cached", scope);

        const fresh = await this.observations.capture(
          page,
          session.sessionId,
          locator,
        );

        const currentAccess = this.policy.canAccessTab(session, tab);
        if (!currentAccess.ok) return currentAccess;

        return fresh.ok ? render(fresh.value, "fresh") : fresh;
      }

      if (search && latest && (latest.wholePage || input.snapshotId)) {
        return render(latest, "cached");
      }

      const fresh = await this.observations.capture(page, session.sessionId);
      const access = this.policy.canAccessTab(session, tab);
      if (!access.ok) return access;

      return fresh.ok ? render(fresh.value, "fresh") : fresh;
    });
  }

  async inspectElement(
    session: BrowserSessionContext,
    input: ElementTarget,
    report?: ReportBrowserEvidence,
  ) {
    return this.readElement(
      session,
      input,
      inspectElement,
      "control-state",
      report,
    );
  }

  async getTextContent(
    session: BrowserSessionContext,
    input: TextReadTarget,
    report?: ReportBrowserEvidence,
  ) {
    return this.readElement(
      session,
      input,
      readVisibleText,
      "document-text",
      report,
      input.mode,
    );
  }

  async screenshot(
    session: BrowserSessionContext,
    input: (
      | { tabId: string; ref?: never; snapshotId?: never }
      | ElementTarget
    ) & { options?: PageScreenshotOptions },
    report?: ReportBrowserEvidence,
  ) {
    const { fullPage, clip, ...elementOptions } = input.options ?? {};
    const imageOptions = {
      type: "jpeg",
      quality: 70,
      scale: "css",
      ...elementOptions,
    } as const;

    const encode = (image: Buffer) =>
      `data:image/jpeg;base64,${image.toString("base64")}`;

    if (input.ref !== undefined) {
      return this.readElement(
        session,
        input,
        async (handle) => encode(await handle.screenshot(imageOptions)),
        "screenshot",
        report,
      );
    }

    return this.withTab(session, input.tabId, async (tab) => {
      const revision = this.observations.revision(tab.page);
      const snapshotId = this.observations.latest(
        tab.page,
        session.sessionId,
      )?.id;
      const result = await Result.fromPromise(
        tab.page.screenshot({ ...imageOptions, fullPage, clip }),
      );
      const access = this.policy.canAccessTab(session, tab);
      if (!access.ok) return access;

      if (result.ok)
        report?.({
          purpose: "screenshot",
          tabId: tab.id,
          revision,
          snapshotId,
          ...(!fullPage && !clip
            ? { viewportSignature: Bun.hash(result.value) }
            : {}),
        });

      return result.ok
        ? Result.Ok(encode(result.value))
        : toolFailure(
            "BROWSER_ERROR",
            "tab screenshot",
            "Check the tab or try with default screenshot options.",
          );
    });
  }

  async click(
    session: BrowserSessionContext,
    input: ElementTarget,
    report?: ReportBrowserEvidence,
  ) {
    return this.actOnElement(
      session,
      input,
      (element) => element.click(),
      true,
      report,
    );
  }

  async setChecked(
    session: BrowserSessionContext,
    input: ElementTarget & { checked: boolean },
  ) {
    return this.actOnElement(session, input, async (element) => {
      await element.setChecked(input.checked);
      return element.isChecked();
    });
  }

  async fillText(
    session: BrowserSessionContext,
    input: ElementTarget & { text: string },
  ) {
    return this.actOnElement(session, input, async (element) => {
      const maskPassword = await element.evaluate(
        (node) => node instanceof HTMLInputElement && node.type === "password",
      );
      await element.fill(input.text);
      const state = await readElementState(element, {
        expectedText: input.text,
        maskPassword,
      });
      if (state?.value === undefined || state.matchesRequested === undefined)
        throw new Error("Current field value is unavailable");

      return {
        value: state.value,
        matchesRequested: state.matchesRequested,
        truncated: state.truncated === true,
        password: maskPassword || state.password === true,
      };
    });
  }

  async clear(session: BrowserSessionContext, input: ElementTarget) {
    return this.actOnElement(session, input, (element) => element.fill(""));
  }

  async scrollIntoView(session: BrowserSessionContext, input: ElementTarget) {
    return this.actOnElement(
      session,
      input,
      (element) => element.scrollIntoViewIfNeeded(),
      false,
    );
  }

  async selectOption(
    session: BrowserSessionContext,
    input: ElementTarget & BrowserSelectOption,
  ) {
    const { label, value, index } = input;
    return this.actOnElement(session, input, async (element) => {
      await element.selectOption({ label, value, index });
      const state = await readElementState(element);
      if (!state?.selectedOptions)
        throw new Error("Current selection is unavailable");

      return {
        selectedOptions: state.selectedOptions,
        truncated: state.truncated === true,
      };
    });
  }

  private async actOnElement<T>(
    session: BrowserSessionContext,
    input: ElementTarget,
    action: (element: ElementHandle) => Promise<T>,
    checkEnabled = true,
    reportNavigation?: ReportBrowserEvidence,
  ) {
    return this.withElement(session, input, async (element, recheck, tab) => {
      if (checkEnabled) {
        const enabled = await Result.fromPromise(element.isEnabled());
        const current = recheck();
        if (!current.ok) return current;

        if (enabled.ok && !enabled.value) {
          return toolFailure(
            "NOT_ACTIONABLE",
            "ref is disabled",
            "Observe the current state and retry only if the element becomes enabled.",
          );
        }
      }

      const connected = await Result.fromPromise(
        element.evaluate((node) => node.isConnected),
      );
      const current = recheck();
      if (!current.ok) return current;
      if (!connected.ok || !connected.value) return staleRef("ref");

      const before = reportNavigation && this.documentIdentity(tab.page);
      const source = reportNavigation
        ? this.observations.latest(tab.page, session.sessionId)
        : undefined;
      const entry = source?.issued.get(input.ref)?.entry;
      const label = entry?.role === "link" && entry.name?.trim().slice(0, 80);
      const sourceHeading =
        source && label ? observationHeading(source) : undefined;
      const revision = this.observations.revision(tab.page);
      const result = await Result.fromPromise(action(element));

      const readback =
        result.ok && result.value !== undefined ? recheck() : undefined;
      if (
        readback?.ok === false &&
        readback.error instanceof ToolFailure &&
        readback.error.kind === "ACCESS_DENIED"
      )
        return readback;

      if (!result.ok || readback?.ok === false) {
        return toolFailure(
          "ACTION_UNCERTAIN",
          "element action",
          "Observe the affected tab and verify whether the action took effect before retrying.",
        );
      }

      if (
        reportNavigation &&
        before &&
        this.policy.canAccessTab(session, tab).ok
      ) {
        const to = this.documentIdentity(tab.page);
        if (
          before.id !== to.id &&
          this.observations.revision(tab.page) > revision
        ) {
          reportNavigation({
            purpose: "navigation",
            tabId: tab.id,
            revision: this.observations.revision(tab.page),
            destination: tab.page.url(),
            transition: {
              from: before,
              to,
              label: entry && recoveryLinkLabel(entry),
            },
            ...(sourceHeading && label
              ? { link: { sourceHeading, label } }
              : {}),
          });
        }
      }
      return Result.Ok(result.value);
    });
  }

  private async readElement(
    session: BrowserSessionContext,
    input: ElementTarget,
    read: (
      element: ElementHandle,
    ) => Promise<string | Awaited<ReturnType<typeof readVisibleText>>>,
    purpose: "control-state" | "screenshot" | "document-text",
    report?: ReportBrowserEvidence,
    mode?: TextReadTarget["mode"],
  ) {
    return this.withElement(session, input, async (element, recheck, tab) => {
      const observation = this.observations.latest(tab.page, session.sessionId);
      const heading = observation?.issued.get(input.ref);
      const section =
        mode === "section" && observation && heading
          ? sectionRange(observation, heading)
          : undefined;
      const sectionFailure = () =>
        toolFailure(
          "NOT_ACTIONABLE",
          "section boundary could not be established for ref",
          "Use a visible heading from a complete capture of its region, or find and read a narrower element.",
        );
      if (mode === "section" && !section) return sectionFailure();
      const result = await Result.fromPromise(
        section ? readSectionText(tab.page, element, section) : read(element),
      );
      const current = recheck();
      if (!current.ok) return current;

      if (result.ok && result.value !== null) {
        if (section) {
          const attached = await Result.fromPromise(
            element.evaluate((node) => node.isConnected),
          );
          const stillCurrent = recheck();
          if (!stillCurrent.ok) return stillCurrent;
          if (!attached.ok || !attached.value) return staleRef("ref");
        }
        const origin = {
          tabId: tab.id,
          revision: this.observations.revision(tab.page),
          snapshotId: input.snapshotId,
          document: this.documentIdentity(tab.page),
        };
        if (typeof result.value !== "string") {
          const { content, excerpt } = result.value;
          report?.({
            ...origin,
            purpose: "document-text",
            source: excerpt && {
              kind: section ? "section" : "text",
              documentId: this.observations.documentId(tab.page),
              routeKey: Bun.hash(tab.page.url()),
              heading:
                section && heading?.sourceFact?.kind === "paragraph"
                  ? heading.sourceFact.text
                  : observation && sourceHeading(observation),
              facts: [{ kind: "excerpt", text: excerpt.text }],
              truncated: excerpt.truncated,
            },
          });
          return Result.Ok(content);
        }
        report?.({
          ...origin,
          purpose,
        });
        return Result.Ok(result.value);
      }

      const connected = await Result.fromPromise(
        element.evaluate((node) => node.isConnected),
      );
      const stillCurrent = recheck();
      if (!stillCurrent.ok) return stillCurrent;
      if (!connected.ok || !connected.value) return staleRef("ref");
      if (section) return sectionFailure();

      if (result.ok) {
        return toolFailure(
          "NOT_ACTIONABLE",
          "ref is not readable",
          "Observe the element again and use a visible target.",
        );
      }

      return toolFailure(
        "BROWSER_ERROR",
        "element reader",
        "Observe the element again or use a different reading strategy.",
      );
    });
  }

  private async withElement<T>(
    session: BrowserSessionContext,
    input: ElementTarget,
    use: (
      element: ElementHandle,
      recheck: () => Result<void>,
      tab: BrowserTab,
    ) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    return this.withTab(session, input.tabId, async (tab) => {
      const { page } = tab;

      const recheck = () => {
        const access = this.policy.canAccessTab(session, tab);
        if (!access.ok) return access;

        const current = this.observations.latest(page, session.sessionId);

        if (
          !page.isClosed() &&
          current?.id === input.snapshotId &&
          current.issued.has(input.ref)
        )
          return Result.Ok(undefined);

        return staleRef();
      };

      const current = recheck();
      if (!current.ok) return current;

      const target = await Result.fromPromise(
        page.getByRef(input.ref).elementHandle({ timeout: 400 }),
      );

      if (!target.ok) {
        const current = recheck();
        if (!current.ok) return current;
        if (target.error instanceof errors.TimeoutError) return staleRef("ref");
        return toolFailure(
          "BROWSER_ERROR",
          "ref resolution",
          "Refresh the affected tab before choosing a target.",
        );
      }

      try {
        const owner = await Result.fromPromise(target.value.ownerFrame());
        const current = recheck();
        if (!current.ok) return current;
        if (!owner.ok || owner.value !== page.mainFrame())
          return staleRef("ref");
        return await use(target.value, recheck, tab);
      } finally {
        await target.value.dispose().catch(() => undefined);
      }
    });
  }

  private async withTab<T>(
    session: BrowserSessionContext,
    tabId: string,
    use: (tab: BrowserTab) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const tab = this.resolveAuthorizedTab(session, tabId);
    if (!tab.ok) return tab;

    return this.observations.run(tab.value.page, tabId, async () => {
      const current = this.resolveAuthorizedTab(session, tabId);
      if (!current.ok) return current;

      if (current.value.page !== tab.value.page)
        return staleRef("tab document");

      return use(current.value);
    });
  }

  observationEvidence(
    session: BrowserSessionContext,
    tabId: string,
  ): ObservationState | undefined {
    const tab = this.resolveAuthorizedTab(session, tabId);
    if (!tab.ok || tab.value.page.isClosed()) return undefined;

    const observation = this.observations.latest(
      tab.value.page,
      session.sessionId,
    );
    return {
      revision: this.observations.revision(tab.value.page),
      document: this.documentIdentity(tab.value.page),
      snapshotId: observation?.id,
      targetKey:
        observation &&
        ((ref) => {
          const node = observation.issued.get(ref);
          return node && recoveryTarget(observation, node);
        }),
    };
  }

  private documentIdentity(page: Page): DocumentIdentity {
    return {
      id: this.observations.documentId(page),
      route: Bun.hash(page.url()),
    };
  }

  grantTabToSession(sessionId: string, tabId: string): Result<void> {
    this.syncState();
    const tab = this.registry.getById(tabId);
    return tab.ok ? this.accessStore.grant(sessionId, tabId) : tab;
  }

  revokeTabFromSession(sessionId: string, tabId: string): Result<void> {
    const tab = this.registry.getById(tabId);
    if (tab.ok) this.observations.invalidate(tab.value.page, "access-revoked");
    return this.accessStore.revoke(sessionId, tabId);
  }

  resolveAuthorizedTab(
    session: BrowserSessionContext,
    tabId: string,
  ): Result<BrowserTab> {
    this.syncState();
    const tab = this.registry.getById(tabId);
    if (!tab.ok)
      return toolFailure(
        "TAB_UNAVAILABLE",
        "tabId",
        "Use listTabs to choose an accessible tab.",
      );

    const access = this.policy.canAccessTab(session, tab.value);
    if (access.ok) return tab;

    if (this.observations.latest(tab.value.page, session.sessionId)) {
      this.observations.invalidate(tab.value.page, "access-denied");
    }

    return access;
  }

  private syncState(): void {
    const pages = this.runtime.listLivePages();
    this.registry.syncWithLivePages(pages);
    this.accessStore.pruneUnknownTabs(
      new Set(this.registry.listAll().map((tab) => tab.id)),
    );
  }
}
