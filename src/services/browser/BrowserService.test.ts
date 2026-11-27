import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { BrowserContext } from "playwright";
import type { Result } from "@/core/Result";
import { ToolFailure } from "@/core/toolFailure";
import { createBrowserToolManager } from "@/tools/tools/browser";
import { selectBenchmarkCase } from "../../../benchmarks/scenarios/manifest";
import { getIncidentRcaVariant } from "../../../benchmarks/scenarios/variants";
import { startBenchmarkServer } from "../../../benchmarks/server/serveBenchmark";
import { BrowserRuntime } from "./BrowserRuntime";
import { BrowserService } from "./BrowserService";
import type { BrowserEvidence } from "./evidence";
import type { BrowserSessionContext } from "./types";

const session = (sessionId: string): BrowserSessionContext => ({
  sessionId,
  config: {
    env: {},
    preferences: {
      allowedUrls: [],
      autoAllowAllTabs: false,
      promptCaching: { enabled: false, minCharacters: 2048 },
    },
  },
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function failure(result: Result<unknown>) {
  if (result.ok) throw new Error("Expected failure");
  expect(result.error).toBeInstanceOf(ToolFailure);
  return (result.error as ToolFailure).kind;
}

function observation(result: Result<string>) {
  const text = value(result);
  const [header, ...lines] = text.split("\n").map((line) => JSON.parse(line));
  const entries: {
    role: string;
    ref?: string;
    name?: string;
    next?: string;
    nearbyText?: string;
    sharedNearbyText?: string;
    heading?: string;
  }[] = lines;
  return {
    text,
    snapshotId: header.snapshotId as string,
    generation: header.generation,
    status: header.status,
    truncated: header.truncated,
    next: header.next as string | undefined,
    entries,
    byName: (name: string) => {
      const ref = entries.find((entry) => entry.name === name)?.ref;
      if (!ref) throw new Error(`No ref for ${name}: ${text}`);
      return ref;
    },
  };
}

describe("browser ref contract", () => {
  const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
  const runtime = new BrowserRuntime({
    headless: true,
    executablePath:
      PLAYWRIGHT_CHROMIUM_EXECUTABLE || Bun.which("chromium") || undefined,
  });
  const browser = new BrowserService(runtime);
  const first = session("first");
  const second = session("second");
  let context: BrowserContext;

  beforeAll(async () => {
    context = value(await runtime.ensureContext());
  });

  afterAll(async () => {
    await context?.browser()?.close();
  });

  async function fixture(html: string) {
    const page = await context.newPage();
    await page.setContent(html);
    const tabs = value(
      await browser.listTabs({
        ...first,
        config: {
          ...first.config,
          preferences: { ...first.config.preferences, autoAllowAllTabs: true },
        },
      }),
    );
    const tabId = tabs.at(-1)?.id;
    if (!tabId) throw new Error("Test page not registered");
    value(browser.grantTabToSession(first.sessionId, tabId));
    return { page, tabId };
  }

  test.each([
    "easy",
    "hard",
  ] as const)("reads the final RCA checkpoint in one bounded section read (%s)", async (difficulty) => {
    const benchmarkCase = selectBenchmarkCase({
      site: "incident-rca",
      difficulty,
      seed: 0,
    });
    if (!benchmarkCase) throw new Error("Missing timeline fixture");
    const server = startBenchmarkServer({ benchmarkCase, port: 0 });
    const { page, tabId } = await fixture("");
    try {
      await page.goto(new URL("/timeline", server.entryUrl).href);
      const overview = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      const heading = observation(
        await browser.findElements(first, {
          tabId,
          snapshotId: overview.snapshotId,
          role: "heading",
          text: "Final RCA checkpoint",
        }),
      );
      const target = {
        tabId,
        snapshotId: heading.snapshotId,
        ref: heading.byName("Final RCA checkpoint"),
        mode: "section" as const,
      };
      const reports: BrowserEvidence[] = [];
      const text = value(
        await browser.getTextContent(first, target, (evidence) => {
          reports.push(evidence);
        }),
      );
      const expected = getIncidentRcaVariant(0);
      for (const fact of [
        expected.startTime,
        expected.mitigationTime,
        expected.affectedServiceLabel,
        expected.rootCauseLabel,
        expected.rootCauseCode,
        expected.followUpOwner,
      ])
        expect(text).toContain(fact);
      expect(text).not.toContain("Post-diagnosis chatter");
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
      expect(reports).toEqual([
        expect.objectContaining({
          purpose: "document-text",
          source: expect.objectContaining({
            kind: "section",
            heading: "Final RCA checkpoint",
            facts: [{ kind: "excerpt", text }],
            truncated: false,
          }),
        }),
      ]);
      expect(overview.entries.some(({ role }) => role === "navigation")).toBe(
        true,
      );
      value(
        await browser.click(first, {
          tabId,
          snapshotId: overview.snapshotId,
          ref: overview.byName("Back"),
        }),
      );
      expect(new URL(page.url()).pathname).toBe("/workspace");
    } finally {
      await page.close();
      server.stop();
    }
  });

  test("finds the hard invoice Supplier key textbox by nearby text", async () => {
    const benchmarkCase = selectBenchmarkCase({
      site: "invoice-reconciliation",
      difficulty: "hard",
      seed: 0,
    });
    if (!benchmarkCase) throw new Error("Missing invoice fixture");
    const server = startBenchmarkServer({ benchmarkCase, port: 0 });
    const { page, tabId } = await fixture("");
    try {
      await page.goto(new URL("/invoices/target", server.entryUrl).href);
      const match = observation(
        await browser.findElements(first, {
          tabId,
          text: "Supplier key",
          role: "textbox",
        }),
      );
      expect(match.status).toBe("MATCH");
      const [control] = match.entries;
      expect(control).toMatchObject({
        role: "textbox",
        nearbyText: "Supplier key",
      });
      expect(control?.name).toBeUndefined();
      if (!control?.ref) throw new Error("No textbox ref");
      expect(await page.getByRef(control.ref).getAttribute("name")).toBe(
        "vendorId",
      );
      expect(match.entries[0]?.heading).toBe("Reconciliation submission");
    } finally {
      await page.close();
      server.stop();
    }
  });

  test("surfaces a shared nearby label without treating it as a control name", async () => {
    const { page, tabId } = await fixture(`
      <main>
        <div><span>Shared label</span><input><input></div>
        <div><span hidden>Hidden label</span><input></div>
        <div><span contenteditable>Editable label</span><input></div>
        <div><span>Different wrapper</span></div><input>
      </main>`);
    try {
      const matches = observation(
        await browser.findElements(first, {
          tabId,
          role: "textbox",
          text: "Shared label",
        }),
      );
      expect(matches.status).toBe("AMBIGUOUS_TARGET");
      expect(matches.next).toContain("does not identify a unique control");
      expect(matches.entries).toHaveLength(2);
      for (const control of matches.entries) {
        expect(control.sharedNearbyText).toBe("Shared label");
        expect(control.nearbyText).toBeUndefined();
        expect(control.name).toBeUndefined();
      }
      for (const text of [
        "Hidden label",
        "Editable label",
        "Different wrapper",
      ]) {
        expect(
          failure(
            await browser.findElements(first, {
              tabId,
              role: "textbox",
              text,
            }),
          ),
        ).toBe("NO_MATCH");
      }
    } finally {
      await page.close();
    }
  });

  test("reads the right region and preserves inline text without leaking hidden or editable data", async () => {
    const { page, tabId } = await fixture(`
      <main aria-label="Primary">
        <p>Use the Checkpoint below.</p><h2>Checkpoint</h2>
        <p>Start: <strong>09:12</strong>.</p>
        <h3>Details</h3><div>Owner: <span>Mara Vale</span>.</div>
        <p hidden>Hidden secret</p><p style="display:none">Invisible secret</p>
        <p>Public text <span contenteditable>Editable secret</span>and <input value="Live secret">more.</p>
        <aside aria-label="Other landmark"><h2>Checkpoint</h2><p>Unrelated secret</p></aside>
        <p>End of first checkpoint.</p>
        <h2>Checkpoint</h2><p>Different checkpoint.</p>
      </main>`);
    try {
      const matches = observation(
        await browser.findElements(first, { tabId, text: "Checkpoint" }),
      );
      expect(matches.status).toBe("AMBIGUOUS_TARGET");
      expect(matches.entries[0]?.role).toBe("heading");
      const [firstHeading, otherLandmark, lastHeading] = matches.entries.filter(
        ({ role }) => role === "heading",
      );
      const target = {
        tabId,
        snapshotId: matches.snapshotId,
        ref: firstHeading?.ref ?? "",
      };
      const read = value(
        await browser.getTextContent(first, { ...target, mode: "section" }),
      );
      expect(read).toBe(
        "Start: 09:12.\nDetails\nOwner: Mara Vale.\nPublic text and more.\nEnd of first checkpoint.",
      );
      expect(value(await browser.getTextContent(first, target))).toBe(
        "Checkpoint",
      );
      expect(
        value(
          await browser.getTextContent(first, {
            ...target,
            ref: otherLandmark?.ref ?? "",
            mode: "section",
          }),
        ),
      ).toBe("Unrelated secret");
      expect(
        value(
          await browser.getTextContent(first, {
            ...target,
            ref: lastHeading?.ref ?? "",
            mode: "section",
          }),
        ),
      ).toBe("Different checkpoint.");
      const nonHeading =
        matches.entries.find(({ role }) => role === "paragraph")?.ref ?? "";
      expect(
        failure(
          await browser.getTextContent(first, {
            ...target,
            ref: nonHeading,
            mode: "section",
          }),
        ),
      ).toBe("NOT_ACTIONABLE");
    } finally {
      await page.close();
    }
  });

  test("caps section bytes, blocks and nodes and does not expand a partial capture", async () => {
    const { page, tabId } = await fixture(`<main>
      <h2>Bytes</h2><p>First complete block</p><p>${"🦉".repeat(600)}</p><p>Not returned</p>
      <h2>Blocks</h2>${Array.from({ length: 55 }, (_, i) => `<p>Block ${i + 1}</p>`).join("")}
      <h2>Nodes</h2><p>Before hidden nodes</p>
      <div>${"<span hidden>Hidden text</span>".repeat(2001)}</div><p>Beyond node budget</p>
      <h2>End</h2>
    </main>`);
    try {
      const snapshot = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      for (const label of ["Bytes", "Blocks", "Nodes"]) {
        const text = value(
          await browser.getTextContent(first, {
            tabId,
            snapshotId: snapshot.snapshotId,
            ref: snapshot.byName(label),
            mode: "section",
          }),
        );
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
        expect(text).toContain("findElements");
        if (label === "Bytes") {
          expect(text).toStartWith(
            "First complete block\n[Section truncated: bytes.",
          );
          expect(text).not.toContain("Not returned");
        } else if (label === "Blocks") {
          expect(text).toContain(
            "Block 48\n[Section truncated: nodes or blocks.",
          );
          expect(text).not.toContain("Block 49");
        } else {
          expect(text).toContain("[Section truncated: nodes or blocks.");
          expect(text).not.toMatch(/Hidden text|Beyond node budget/);
        }
      }
      await page.setContent(
        `<main><h2>Partial</h2>${"<p>Filler</p>".repeat(650)}<h2>Omitted boundary</h2></main>`,
      );
      const partial = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(partial.next).toContain("Capture limit reached");
      expect(
        failure(
          await browser.getTextContent(first, {
            tabId,
            snapshotId: partial.snapshotId,
            ref: partial.byName("Partial"),
            mode: "section",
          }),
        ),
      ).toBe("NOT_ACTIONABLE");
    } finally {
      await page.close();
    }
  });

  test("keeps late navigation and controls even when the heading index is clipped", async () => {
    const { page, tabId } = await fixture(`<main>
      <h1>Overview</h1>
      ${Array.from({ length: 100 }, (_, i) => `<section><h2>Heading ${i}</h2><p>Noise</p></section>`).join("")}
      <nav><a href="#workspace">Return to workspace</a></nav><button>Action</button>
    </main>`);
    try {
      const snapshot = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(snapshot.byName("Return to workspace")).toBeTruthy();
      expect(snapshot.byName("Action")).toBeTruthy();
      expect(snapshot.text).not.toContain('"Heading 99"');
      expect(snapshot.next).toContain("continue the heading index");
      const last = observation(
        await browser.findElements(first, {
          tabId,
          snapshotId: snapshot.snapshotId,
          text: "Heading 99",
          role: "heading",
        }),
      );
      expect(last.byName("Heading 99")).toBeTruthy();
    } finally {
      await page.close();
    }
  });

  test.each([
    "navigation",
    "detachment",
    "revocation",
  ] as const)("rejects section reads interrupted by %s without reporting evidence", async (interruption) => {
    const { page, tabId } = await fixture(
      "<main><h2>Checkpoint</h2><p>Old document facts</p><h2>End</h2></main>",
    );
    try {
      const snapshot = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      const getByRef = page.getByRef.bind(page);
      const intercept = spyOn(page, "getByRef").mockImplementationOnce(
        (ref) => {
          const locator = getByRef(ref);
          const elementHandle = locator.elementHandle.bind(locator);
          spyOn(locator, "elementHandle").mockImplementationOnce(
            async (options) => {
              const handle = await elementHandle(options);
              const evaluate = handle.evaluate.bind(handle);
              spyOn(handle, "evaluate").mockImplementationOnce(
                async (...args: Parameters<typeof handle.evaluate>) => {
                  const result = await evaluate(...args);
                  switch (interruption) {
                    case "navigation":
                      await page.goto("about:blank?interrupted-section");
                      break;
                    case "detachment":
                      await page
                        .locator("h2")
                        .first()
                        .evaluate((heading) => heading.remove());
                      break;
                    case "revocation":
                      value(
                        browser.revokeTabFromSession(first.sessionId, tabId),
                      );
                      break;
                  }
                  return result;
                },
              );
              return handle;
            },
          );
          return locator;
        },
      );
      const reports: BrowserEvidence[] = [];
      try {
        expect(
          failure(
            await browser.getTextContent(
              first,
              {
                tabId,
                snapshotId: snapshot.snapshotId,
                ref: snapshot.byName("Checkpoint"),
                mode: "section",
              },
              (evidence) => reports.push(evidence),
            ),
          ),
        ).toBe(interruption === "revocation" ? "ACCESS_DENIED" : "STALE_REF");
        expect(reports).toEqual([]);
      } finally {
        intercept.mockRestore();
      }
    } finally {
      await page.close();
    }
  });

  test("reports fresh and cached evidence at capture, and shared captures invalidate ownership", async () => {
    const { page, tabId } = await fixture(
      `<section aria-label="Panel"><button>Apply</button></section>`,
    );
    try {
      const evidence: BrowserEvidence[] = [];
      const report = (item: BrowserEvidence) => evidence.push(item);
      const fresh = observation(
        await browser.getAriaSnapshot(first, { tabId }, report),
      );
      const scopeRef = fresh.byName("Panel");
      const scoped = observation(
        await browser.getAriaSnapshot(
          first,
          {
            tabId,
            snapshotId: fresh.snapshotId,
            scopeRef,
          },
          report,
        ),
      );
      expect(scoped.snapshotId).toBe(fresh.snapshotId);
      expect(fresh.generation).toBe("fresh");
      expect(scoped.generation).toBe("cached");
      expect(evidence).toMatchObject([
        {
          purpose: "snapshot",
          tabId,
          snapshotId: fresh.snapshotId,
          generation: "fresh",
          wholePage: true,
        },
        {
          purpose: "snapshot",
          tabId,
          snapshotId: fresh.snapshotId,
          generation: "cached",
          wholePage: false,
        },
      ]);
      const state = browser.observationEvidence(first, tabId);
      expect(state).toBeDefined();
      expect(evidence[0]).toMatchObject({
        revision: state?.revision,
        snapshotId: state?.snapshotId,
      });
      value(browser.grantTabToSession(second.sessionId, tabId));
      value(await browser.getAriaSnapshot(second, { tabId }));
      expect(
        browser.observationEvidence(first, tabId)?.snapshotId,
      ).toBeUndefined();
      value(browser.revokeTabFromSession(first.sessionId, tabId));
      expect(browser.observationEvidence(first, tabId)).toBeUndefined();
    } finally {
      await page.close();
    }
  });

  test("debug logs correlate query-only navigations without recording the URL", async () => {
    const { page, tabId } = await fixture("");
    const flag = "BROWSER_AGENT_DEBUG";
    const previous = process.env[flag];
    process.env[flag] = "1";
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      const url = "https://example.test/private-page";
      await page.route(url, (route) =>
        route.fulfill({ body: "<h1>Hello</h1>" }),
      );
      await page.goto(url);
      const snapshot = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      const navigated = page.waitForEvent("framenavigated");
      await page.evaluate(() =>
        history.replaceState(null, "", "?private=secret"),
      );
      await navigated;

      const logs = stderr.mock.calls.map(([line]) => JSON.parse(line));
      expect(logs).toContainEqual(
        expect.objectContaining({
          event: "observation.invalidated",
          reason: "frame-navigated",
          frame: "main",
          urlChanged: true,
          queryOnly: true,
          tabId,
          snapshotId: snapshot.snapshotId,
        }),
      );
      expect(JSON.stringify(logs)).not.toMatch(/example\.test|private|secret/);
    } finally {
      stderr.mockRestore();
      if (previous === undefined) delete process.env[flag];
      else process.env[flag] = previous;
      await page.close();
    }
  });

  test("equivalent search results keep their signature across snapshot refreshes", async () => {
    const { page, tabId } = await fixture(`
      <main>
        <p>Choose the division queue that owns Project Heron.</p>
        <a href="#queue">Coastal Systems: active release queue</a>
      </main>`);
    try {
      const report = (evidence: BrowserEvidence) =>
        "signature" in evidence && signatures.push(evidence.signature);
      const signatures: (bigint | undefined)[] = [];
      const initial = observation(
        await browser.getAriaSnapshot(first, { tabId }, report),
      );
      const exact = observation(
        await browser.findElements(
          first,
          { tabId, text: "Project Heron" },
          report,
        ),
      );
      const refreshed = observation(
        await browser.getAriaSnapshot(first, { tabId }, report),
      );
      const scoped = observation(
        await browser.findElements(
          first,
          {
            tabId,
            snapshotId: refreshed.snapshotId,
            scopeRef: refreshed.entries.find((entry) => entry.role === "main")
              ?.ref,
            text: "Heron",
          },
          report,
        ),
      );
      value(await browser.findElements(first, { tabId, role: "link" }, report));

      expect(refreshed.snapshotId).not.toBe(initial.snapshotId);
      expect(exact.entries.map(({ role }) => role)).toEqual(["paragraph"]);
      expect(scoped.entries).toEqual(exact.entries);
      expect(signatures).toHaveLength(5);
      expect(typeof signatures[0]).toBe("bigint");
      expect(signatures[2]).toBe(signatures[0]);
      expect(signatures[3]).toBe(signatures[1]);
      expect(signatures[4]).not.toBe(signatures[1]);
    } finally {
      await page.close();
    }
  });

  test("scopes duplicate names without refreshing other refs", async () => {
    const { page, tabId } = await fixture(`
      <section aria-label="North"><button onclick="this.textContent='North clicked'">Save [1]</button></section>
      <section aria-label="South"><button onclick="this.textContent='South clicked'">Save [1]</button></section>`);

    const overview = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    const { snapshotId } = overview;
    const both = observation(
      await browser.findElements(first, { tabId, text: "[1]", role: "button" }),
    );
    expect(both.status).toBe("AMBIGUOUS_TARGET");
    expect(both.snapshotId).toBe(snapshotId);
    expect(new Set(both.entries.map((entry) => entry.ref)).size).toBe(2);
    expect(both.text).toContain("region South");
    expect(
      failure(await browser.findElements(first, { tabId, text: ".*" })),
    ).toBe("NO_MATCH");

    const scopeRef = overview.byName("South");
    const scoped = observation(
      await browser.getAriaSnapshot(first, { tabId, snapshotId, scopeRef }),
    );
    expect(scoped.snapshotId).toBe(snapshotId);
    expect(scoped.text).not.toContain("region North");
    const target = observation(
      await browser.findElements(first, {
        tabId,
        snapshotId,
        scopeRef,
        text: "save [1]",
      }),
    );
    expect(target.entries).toHaveLength(1);
    value(
      await browser.click(first, {
        tabId,
        snapshotId,
        ref: target.byName("Save [1]"),
      }),
    );
    expect(
      await page
        .getByRole("region", { name: "North" })
        .getByRole("button")
        .innerText(),
    ).toBe("Save [1]");
    expect(
      await page
        .getByRole("region", { name: "South" })
        .getByRole("button")
        .innerText(),
    ).toBe("South clicked");
    await page.close();
  });

  test("omits iframe content and keeps main-page refs through iframe navigation and detach", async () => {
    const { page, tabId } = await fixture(
      `<button onclick="this.textContent='Main clicked'">Main action</button>
      <iframe title="Embedded page" srcdoc="<button>Embedded action</button>"></iframe>`,
    );
    const iframe = page.locator("iframe");
    const frame = page.frameLocator("iframe");
    await frame.getByRole("button", { name: "Embedded action" }).waitFor();

    // Navigate the iframe after Playwright has built the raw tree but before
    // the service finishes capturing it.
    const capture = page.ariaSnapshotJSON.bind(page);
    const spy = spyOn(page, "ariaSnapshotJSON").mockImplementationOnce(
      async (options) => {
        const raw = await capture(options);
        await iframe.evaluate((node) =>
          node.setAttribute("srcdoc", "<button>Replacement action</button>"),
        );
        await frame
          .getByRole("button", { name: "Replacement action" })
          .waitFor();
        return raw;
      },
    );
    try {
      const overview = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(overview.text).not.toMatch(/Embedded|Replacement/);
      expect(overview.entries.some(({ role }) => role === "iframe")).toBe(
        false,
      );
      expect(
        failure(
          await browser.findElements(first, { tabId, text: "Embedded action" }),
        ),
      ).toBe("NO_MATCH");

      const detached = page.waitForEvent("framedetached");
      await iframe.evaluate((node) => node.remove());
      await detached;
      const target = {
        tabId,
        snapshotId: overview.snapshotId,
        ref: overview.byName("Main action"),
      };
      value(await browser.click(first, target));
      expect(await page.getByRole("button").innerText()).toBe("Main clicked");
    } finally {
      spy.mockRestore();
      await page.close();
    }
  });

  test("stales refs after a fresh snapshot, element replacement, main navigation or close", async () => {
    const { page, tabId } = await fixture("<button>Same</button>");
    const original = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    const originalTarget = {
      tabId,
      snapshotId: original.snapshotId,
      ref: original.byName("Same"),
    };
    const newer = observation(await browser.getAriaSnapshot(first, { tabId }));
    expect(failure(await browser.click(first, originalTarget))).toBe(
      "STALE_REF",
    );

    const newerTarget = {
      tabId,
      snapshotId: newer.snapshotId,
      ref: newer.byName("Same"),
    };
    await page
      .getByRole("button", { name: "Same" })
      .evaluate((node) => node.replaceWith(node.cloneNode(true)));
    expect(failure(await browser.click(first, newerTarget))).toBe("STALE_REF");
    const replacement = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    const beforeNavigation = {
      tabId,
      snapshotId: replacement.snapshotId,
      ref: replacement.byName("Same"),
    };
    await page.goto("data:text/html,<button>Same</button>");
    expect(failure(await browser.click(first, beforeNavigation))).toBe(
      "STALE_REF",
    );
    await page.close();
    expect(failure(await browser.click(first, beforeNavigation))).toBe(
      "TAB_UNAVAILABLE",
    );
  });

  test("same-page captures supersede other sessions and regrant cannot revive revoked refs", async () => {
    const { page, tabId } = await fixture("<button>Shared</button>");
    value(browser.grantTabToSession(second.sessionId, tabId));
    const [one, two] = (
      await Promise.all([
        browser.getAriaSnapshot(first, { tabId }),
        browser.getAriaSnapshot(second, { tabId }),
      ])
    ).map(observation);
    const target = {
      tabId,
      snapshotId: two.snapshotId,
      ref: two.byName("Shared"),
    };
    expect(
      failure(
        await browser.click(first, { ...target, snapshotId: one.snapshotId }),
      ),
    ).toBe("STALE_REF");
    expect(failure(await browser.click(first, target))).toBe("STALE_REF");
    value(await browser.click(second, target));
    value(browser.revokeTabFromSession(second.sessionId, tabId));
    expect(failure(await browser.click(second, target))).toBe("ACCESS_DENIED");
    value(browser.grantTabToSession(second.sessionId, tabId));
    expect(failure(await browser.click(second, target))).toBe("STALE_REF");
    await page.close();
  });

  test("compact overview preserves meaningful hierarchy and fresh captures reveal click effects", async () => {
    const wrappers = "<div>".repeat(8);
    const { page, tabId } = await fixture(`
      <main><section aria-label="Location">
        ${wrappers}<button onclick="document.querySelector('dialog').showModal()">Change city</button>${"</div>".repeat(8)}
        <button aria-label="Unavailable" disabled>Unavailable</button>
        <dialog aria-label="Choose a city"><button>Lviv</button></dialog>
      </section></main>`);
    try {
      const before = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(before.text).not.toMatch(/"path"|"under"/);
      expect(before.text).toMatch(/^ {4}\{.*"name":"Change city"/m);
      expect(before.text).toContain('"disabled":true');
      expect(before.text).not.toContain("Lviv");

      const click = {
        tabId,
        snapshotId: before.snapshotId,
        ref: before.byName("Change city"),
      };
      value(await browser.click(first, click));
      const cached = observation(
        await browser.getAriaSnapshot(first, {
          tabId,
          snapshotId: before.snapshotId,
          scopeRef: before.byName("Location"),
        }),
      );
      expect(cached.generation).toBe("cached");
      expect(cached.snapshotId).toBe(before.snapshotId);
      expect(cached.text).not.toContain("Lviv");

      const after = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(after.generation).toBe("fresh");
      expect(after.snapshotId).not.toBe(before.snapshotId);
      expect(after.byName("Lviv")).toBeTruthy();
      expect(failure(await browser.click(first, click))).toBe("STALE_REF");
    } finally {
      await page.close();
    }
  });

  test("bounds overview entries, never issues omitted refs, and search can retrieve one", async () => {
    const { page, tabId } = await fixture(`
      <main>${Array.from({ length: 160 }, (_, i) => `<button>Entry ${i}</button>`).join("")}</main>`);
    const overview = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    expect(overview.truncated).toBe(true);
    expect(overview.next).toContain("Output limit reached.");
    expect(overview.next).not.toContain("Capture limit");
    expect(overview.entries.length).toBeLessThanOrEqual(110);
    expect(Buffer.byteLength(overview.text)).toBeLessThanOrEqual(7200);
    expect(overview.text).not.toContain("Entry 159");
    const broad = observation(
      await browser.findElements(first, { tabId, role: "button" }),
    );
    expect(broad.truncated).toBe(true);
    expect(broad.next).toContain("Read a relevant match with getTextContent");
    expect(broad.next).toContain("narrow by text, role, or container");
    expect(broad.next).not.toContain("Capture limit");
    const last = observation(
      await browser.findElements(first, { tabId, text: "Entry 159" }),
    );
    const ref = last.byName("Entry 159");
    expect(last.snapshotId).toBe(overview.snapshotId);
    expect(last.generation).toBe("cached");
    value(
      await browser.click(first, { tabId, snapshotId: last.snapshotId, ref }),
    );

    // A fresh app overview is still authoritative even if Playwright reused
    // the same underlying numeric ref for a node omitted from that overview.
    const fresh = observation(await browser.getAriaSnapshot(first, { tabId }));
    expect(
      failure(
        await browser.click(first, {
          tabId,
          snapshotId: fresh.snapshotId,
          ref,
        }),
      ),
    ).toBe("STALE_REF");
    await page.close();
  });

  test("distinguishes an incomplete capture from a shortened result", async () => {
    const { page, tabId } = await fixture(`
      <main><button>Captured target</button>
      ${"<button>Filler</button>".repeat(650)}
      <button>Uncaptured target</button></main>`);
    try {
      const overview = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(overview.truncated).toBe(true);
      expect(overview.next).toContain("Capture limit reached");
      expect(overview.next).toContain("Output limit reached");
      expect(Buffer.byteLength(overview.text)).toBeLessThanOrEqual(7200);

      const captured = observation(
        await browser.findElements(first, {
          tabId,
          text: "Captured target",
          role: "button",
        }),
      );
      expect(captured.status).toBe("MATCH");
      expect(captured.truncated).toBe(true);
      expect(captured.next).toContain("uncaptured entries cannot be searched");
      expect(captured.next).not.toContain("Output limit");

      const missing = await browser.findElements(first, {
        tabId,
        text: "Uncaptured target",
      });
      expect(failure(missing)).toBe("NO_MATCH");
      if (missing.ok)
        throw new Error("Expected uncaptured target to be missing");
      expect(missing.error.hint).toContain("Capture limit reached");
      expect(missing.error.hint).not.toContain("refresh");
    } finally {
      await page.close();
    }
  });

  test("reads exact active appendix values beyond the overview without scrolling", async () => {
    const { page, tabId } = await fixture(`
      <main>
        <aside><p>See Appendix R-3 for incident SY-2209.</p></aside>
        <p>Superseded plan: Thursday 13:05 UTC, 20.2 psi, and Lena Ort.</p>
        ${Array.from({ length: 130 }, (_, i) => `<p>Maintenance note ${i}</p>`).join("")}
        <section id="active-incident">
          <h2>Active Incident Appendix - Appendix R-3</h2>
          <p>Status: active for incident SY-2209.</p>
          <p>The harbor inspection window is <strong>Friday 08:45 UTC</strong>.</p>
          <p>The active sensor threshold is <strong>22.5 psi</strong>.</p>
          <p>The assigned backup operator is <strong>Mara Vale</strong>.</p>
        </section>
      </main>`);
    try {
      const appendix = page.locator("#active-incident");
      expect(
        await appendix.evaluate(
          (node) => node.getBoundingClientRect().top > innerHeight,
        ),
      ).toBe(true);
      const overview = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(overview.truncated).toBe(true);
      expect(overview.text).toContain("findElements");
      expect(
        overview.byName("Active Incident Appendix - Appendix R-3"),
      ).toBeTruthy();
      expect(overview.text).not.toContain("Friday 08:45 UTC");

      const { snapshotId } = overview;
      const broad = observation(
        await browser.findElements(first, {
          tabId,
          snapshotId,
          text: "Appendix R-3",
        }),
      );
      expect(broad.status).toBe("AMBIGUOUS_TARGET");
      expect(
        broad.entries.find(({ role }) => role === "paragraph")?.next,
      ).toBeUndefined();
      expect(
        broad.entries.find(({ role }) => role === "heading")?.next,
      ).toContain('mode: "section"');

      const heading = observation(
        await browser.findElements(first, {
          tabId,
          snapshotId,
          role: "heading",
          text: "Appendix R-3",
        }),
      );
      expect(heading.status).toBe("MATCH");
      const headingRef = heading.byName(
        "Active Incident Appendix - Appendix R-3",
      );
      expect(heading.entries[0]?.next).toContain(
        "not the content that follows it",
      );

      const scopedMiss = await browser.findElements(first, {
        tabId,
        snapshotId,
        scopeRef: headingRef,
        role: "paragraph",
      });
      expect(failure(scopedMiss)).toBe("NO_MATCH");
      if (scopedMiss.ok)
        throw new Error("Expected heading-scoped search to miss");
      expect(scopedMiss.error.hint).toBe(heading.entries[0]?.next);

      const plainParagraph = observation(
        await browser.findElements(first, {
          tabId,
          snapshotId,
          role: "paragraph",
          text: "Maintenance note 129",
        }),
      );
      expect(plainParagraph.status).toBe("MATCH");
      expect(plainParagraph.entries[0]?.next).toBeUndefined();

      for (const [label, expected] of [
        ["harbor inspection window", "Friday 08:45 UTC"],
        ["sensor threshold", "22.5 psi"],
        ["backup operator", "Mara Vale"],
      ] as const) {
        const found = observation(
          await browser.findElements(first, {
            tabId,
            snapshotId,
            role: "paragraph",
            text: label,
          }),
        );
        expect(found.status).toBe("MATCH");
        const scopeRef = found.entries[0]?.ref;
        if (!scopeRef) throw new Error(`No paragraph for ${label}`);
        const readTarget = { tabId, snapshotId, ref: scopeRef };
        expect(found.entries[0]?.next).toContain(
          `getTextContent(${JSON.stringify(readTarget)})`,
        );
        expect(
          value(await browser.getTextContent(first, readTarget)),
        ).toContain(expected);
        const field = observation(
          await browser.getAriaSnapshot(first, { tabId, snapshotId, scopeRef }),
        );
        const ref = field.entries.find(({ role }) => role === "strong")?.ref;
        if (!ref) throw new Error(`No value for ${label}`);
        expect(
          value(
            await browser.getTextContent(first, { tabId, snapshotId, ref }),
          ),
        ).toBe(expected);
      }
      expect(await page.evaluate(() => scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  });

  test("scroll tool rejects zero deltas and forwards both axes", async () => {
    const { page, tabId } = await fixture(
      `<main style="height: 3000px; width: 3000px">Scrollable page</main>`,
    );
    try {
      const manager = createBrowserToolManager();
      const scroll = (deltas: { x?: number; y?: number }) =>
        manager.execute(
          { browser, session: first },
          { toolName: "scroll", callId: "wheel", args: { tabId, ...deltas } },
        );
      expect(failure(await scroll({}))).toBe("INVALID_ARGS");
      expect(failure(await scroll({ x: 0, y: 0 }))).toBe("INVALID_ARGS");
      expect((await scroll({ x: 120, y: 480 })).ok).toBe(true);
      await page.waitForFunction(() => scrollX > 0 && scrollY > 0);
    } finally {
      await page.close();
    }
  });

  test("recapturing a scope cut off by the retained tree issues a new generation", async () => {
    const deep = Array.from(
      { length: 45 },
      (_, i) => `<section aria-label="Depth ${i}">`,
    ).join("");
    const { page, tabId } = await fixture(
      `<button>Outside</button>${deep}<button>Deep save</button>${"</section>".repeat(45)}`,
    );
    const original = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    const scoped = observation(
      await browser.getAriaSnapshot(first, {
        tabId,
        snapshotId: original.snapshotId,
        scopeRef: original.byName("Depth 4"),
      }),
    );
    expect(scoped.snapshotId).not.toBe(original.snapshotId);
    expect(scoped.text).not.toContain("Outside");
    expect(
      failure(
        await browser.click(first, {
          tabId,
          snapshotId: original.snapshotId,
          ref: original.byName("Outside"),
        }),
      ),
    ).toBe("STALE_REF");
    await page.close();
  });

  test("mutates the exact input, checkbox and select through refs", async () => {
    const { page, tabId } = await fixture(`
      <input aria-label="Field" value="old"><input type="checkbox" aria-label="Enabled">
      <select aria-label="Choice"><option>First</option><option>Second</option></select>
      <button disabled>Disabled</button>`);
    const view = observation(await browser.getAriaSnapshot(first, { tabId }));
    const target = (name: string) => ({
      tabId,
      snapshotId: view.snapshotId,
      ref: view.byName(name),
    });
    value(await browser.fillText(first, { ...target("Field"), text: "new" }));
    expect(await page.getByLabel("Field").inputValue()).toBe("new");
    value(await browser.clear(first, target("Field")));
    expect(await page.getByLabel("Field").inputValue()).toBe("");
    value(
      await browser.setChecked(first, { ...target("Enabled"), checked: true }),
    );
    expect(await page.getByLabel("Enabled").isChecked()).toBe(true);
    value(
      await browser.selectOption(first, {
        ...target("Choice"),
        label: "Second",
      }),
    );
    expect(await page.getByLabel("Choice").inputValue()).toBe("Second");
    value(await browser.selectOption(first, { ...target("Choice"), index: 0 }));
    expect(await page.getByLabel("Choice").inputValue()).toBe("First");
    value(
      await browser.selectOption(first, {
        ...target("Choice"),
        value: "Second",
      }),
    );
    expect(await page.getByLabel("Choice").inputValue()).toBe("Second");
    expect(failure(await browser.click(first, target("Disabled")))).toBe(
      "NOT_ACTIONABLE",
    );
    await page.close();
  });

  test("form tools report actual live values without exposing passwords", async () => {
    const { page, tabId } = await fixture(`
      <input aria-label="Contact" value="Default" oninput="this.value = this.value.toUpperCase()">
      <input aria-label="Password" type="password" value="initial-secret">
      <textarea aria-label="Notes">Default notes</textarea>
      <div contenteditable role="textbox" aria-label="Editor">Default editor</div>
      <input type="checkbox" aria-label="Confirmed">
      <select aria-label="Choice" multiple onchange="this.options[0].selected = true">
        <option value="first">First choice</option><option value="second">Second choice</option>
      </select>
    `);
    try {
      const view = observation(await browser.getAriaSnapshot(first, { tabId }));
      const target = (name: string) => ({
        tabId,
        snapshotId: view.snapshotId,
        ref: view.byName(name),
      });
      const manager = createBrowserToolManager();
      const execute = async (
        toolName: string,
        args: unknown,
        fillTextField?: "plain" | "password",
      ) => {
        const [output] = value(
          await manager.execute(
            { browser, session: first },
            { toolName, args, callId: "test" },
          ),
        );
        if (output?.type !== "text")
          throw new Error("Expected text tool output");
        if (fillTextField) expect(output.fillTextField).toBe(fillTextField);
        return output.content;
      };

      expect(
        await execute(
          "fillText",
          { ...target("Contact"), text: "Riley Chen" },
          "plain",
        ),
      ).toBe("Current value: RILEY CHEN\nMatches requested text: false");
      expect(
        JSON.parse(await execute("inspectElement", target("Contact"))),
      ).toMatchObject({ value: "RILEY CHEN" });
      expect(
        await execute(
          "fillText",
          {
            ...target("Password"),
            text: "updated-secret",
          },
          "password",
        ),
      ).toBe("Current value: <password hidden>\nMatches requested text: true");
      const password = await execute("inspectElement", target("Password"));
      expect(JSON.parse(password)).toMatchObject({
        value: "<password hidden>",
      });
      expect(password).not.toContain("updated-secret");

      for (const name of ["Notes", "Editor"]) {
        expect(
          await execute("fillText", {
            ...target(name),
            text: `Updated ${name}`,
          }),
        ).toBe(`Current value: Updated ${name}\nMatches requested text: true`);
        expect(
          JSON.parse(await execute("inspectElement", target(name))),
        ).toMatchObject({ value: `Updated ${name}` });
      }

      expect(
        await execute("setChecked", { ...target("Confirmed"), checked: true }),
      ).toBe("Current checked state: true");
      expect(
        JSON.parse(await execute("inspectElement", target("Confirmed"))),
      ).toMatchObject({ state: { checked: true } });

      const selectedOptions = [
        { label: "First choice", value: "first" },
        { label: "Second choice", value: "second" },
      ];
      expect(
        JSON.parse(
          await execute("selectOption", {
            ...target("Choice"),
            label: "Second choice",
          }),
        ),
      ).toEqual({ selectedOptions, truncated: false });
      expect(
        JSON.parse(await execute("inspectElement", target("Choice"))),
      ).toMatchObject({ selectedOptions });

      const fresh = observation(
        await browser.getAriaSnapshot(first, { tabId }),
      );
      expect(fresh.text).not.toMatch(
        /RILEY CHEN|updated-secret|Updated Notes|Updated Editor/,
      );
    } finally {
      await page.close();
    }
  });

  test("inspection and text projections omit raw markup and private values and enforce UTF-8 caps", async () => {
    const { page, tabId } = await fixture(`
      <main aria-label="Fixture">
        <button data-private="${"💡".repeat(9000)}" onclick="/* inline-private */">Details</button>
        <input aria-label="Password" type="password" value="private-password">
        <input name="hidden-input" type="hidden" value="private-hidden">
        <label>Public comment <textarea>private-textarea</textarea></label>
        <div contenteditable role="textbox" aria-label="Public editor"><p>private-editable</p></div>
        <div style="display:none">private-css-hidden</div>
        <a href="https://example.invalid/?key=private-query#private-fragment">Public link</a>
        <svg><path d="${"M0 0L1 1".repeat(2000)}"><title>private-geometry</title></path></svg>
        <style>/* private-style */</style><script>/* private-script */</script>
        <!-- private-comment -->
        <section aria-label="Long text">${"🌍".repeat(2500)}</section>
      </main>`);
    const view = observation(await browser.getAriaSnapshot(first, { tabId }));
    const target = (name: string) => ({
      tabId,
      snapshotId: view.snapshotId,
      ref: view.byName(name),
    });
    const main = view.entries.find(({ role }) => role === "main")?.ref;
    if (!main) throw new Error("Missing main ref");
    const details = value(
      await browser.inspectElement(first, target("Details")),
    );
    const password = value(
      await browser.inspectElement(first, target("Password")),
    );
    expect(view.byName("Public comment")).toBeTruthy();
    expect(view.byName("Public editor")).toBeTruthy();
    const text = value(
      await browser.getTextContent(first, {
        tabId,
        snapshotId: view.snapshotId,
        ref: main,
      }),
    );
    const long = value(
      await browser.getTextContent(first, target("Long text")),
    );
    const found = await browser.findElements(first, {
      tabId,
      text: "private-password",
    });
    expect(failure(found)).toBe("NO_MATCH");
    expect(JSON.parse(details)).toEqual({ tag: "button", state: {} });
    expect(JSON.parse(password)).toMatchObject({
      tag: "input",
      type: "password",
    });
    for (const part of [details, password, text, long]) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(2048);
    }
    expect(long).toContain(
      "[truncated; use findElements to locate a smaller element, then read its ref with getTextContent]",
    );
    expect(long).not.toContain("\uFFFD");
    expect(
      `${view.text}\n${details}\n${password}\n${text}\n${long}`,
    ).not.toMatch(/private-|<script|<path|onclick|data-private/);
    expect(text).toContain("Public link");
    await page.close();
  });

  test("selectOption publishes a flat schema and validates exactly one option field", async () => {
    const manager = createBrowserToolManager();
    const tool = manager.getTools().find(({ name }) => name === "selectOption");
    expect(tool?.parameters).toMatchObject({
      type: "object",
      properties: {
        label: { type: "string" },
        value: { type: "string" },
        index: { type: "integer", minimum: 0 },
      },
      required: ["tabId", "snapshotId", "ref"],
      additionalProperties: false,
      minProperties: 4,
      maxProperties: 4,
    });
    expect(tool?.parameters).not.toHaveProperty("oneOf");
    expect(tool?.parameters).not.toHaveProperty("properties.type");

    const target = { tabId: "tab-97e0f", snapshotId: "s-current", ref: "e7" };
    const hint = async (args: unknown) => {
      const result = await manager.execute(
        { browser, session: first },
        { toolName: "selectOption", args, callId: "test" },
      );
      expect(failure(result)).toBe("INVALID_ARGS");
      if (result.ok) throw new Error("Expected invalid selectOption arguments");
      return result.error.hint;
    };
    const modes = "Provide exactly one of label, value, or index.";
    expect(await hint('{"tabId":"tab-97e0f"}')).toBe(
      `${modes} Provide the required fields: snapshotId, ref.`,
    );
    const oldShape = await hint({
      ...target,
      type: "private-input",
      label: "South Yard",
    });
    expect(oldShape).toBe("Remove unsupported fields from the arguments.");
    expect(await hint(target)).toBe(modes);
    expect(await hint({ ...target, label: "South Yard", index: 0 })).toBe(
      modes,
    );
    expect(await hint({ ...target, label: 123 })).toBe(
      "label must be of type string.",
    );
    expect(await hint({ ...target, index: -1 })).toBe(
      "index must be at least 0.",
    );
    expect(await hint({ ...target, index: 0.5 })).toBe(
      "index must be of type integer.",
    );
  });

  test("default schemas have no locator language and validation never echoes wrong values", async () => {
    const manager = createBrowserToolManager();
    const definitions = manager.getTools();
    const names = definitions.map(({ name }) => name);
    expect(names).toContain("findElements");
    expect(names).toContain("inspectElement");
    expect(names).not.toContain("getHtmlContent");
    expect(JSON.stringify(definitions)).not.toMatch(
      /"\$ref"|"locator"|"regex"|"selector"/i,
    );
    const execute = (toolName: string, args: unknown) =>
      manager.execute(
        { browser, session: first },
        { toolName, args, callId: "test" },
      );
    expect(
      definitions.find(({ name }) => name === "getTextContent")?.parameters,
    ).toMatchObject({
      type: "object",
      properties: { mode: { enum: ["element", "section"] } },
      additionalProperties: false,
      required: ["tabId", "snapshotId", "ref"],
    });
    expect(
      failure(
        await execute("getTextContent", {
          tabId: "tab-old",
          snapshotId: "s-old",
          ref: "e1",
          mode: "document",
        }),
      ),
    ).toBe("INVALID_ARGS");
    expect(
      failure(
        await execute("click", {
          tabId: "tab-old",
          snapshotId: "s-old",
          ref: "e1",
          mode: "section",
        }),
      ),
    ).toBe("INVALID_ARGS");
    const missingClick = await execute("click", { tabId: "tab-old" });
    expect(missingClick).toMatchObject({
      ok: false,
      error: {
        message: "INVALID_ARGS: click",
        hint: "Provide the required fields: snapshotId, ref.",
      },
    });
    const missingUrl = await execute("navigate", { tabId: "tab-old" });
    expect(missingUrl).toMatchObject({
      ok: false,
      error: { hint: "Provide the required fields: url." },
    });
    const unsupported = await execute("click", {
      tabId: "tab-old",
      snapshotId: "s-old",
      ref: "e1",
      unexpected: "private-value",
    });
    expect(unsupported).toMatchObject({
      ok: false,
      error: { hint: "Remove unsupported fields from the arguments." },
    });
    for (const name of [
      "click",
      "fillText",
      "clear",
      "setChecked",
      "selectOption",
      "scrollIntoView",
      "getTextContent",
      "screenshot",
    ]) {
      const result = await execute(name, {
        tabId: "tab-old",
        locator: { kind: "selector", selector: "private-locator" },
      });
      expect(failure(result)).toBe("INVALID_ARGS");
      if (!result.ok)
        expect(`${result.error.message} ${result.error.hint}`).not.toContain(
          "private-locator",
        );
    }
    expect(
      failure(
        await execute("findElements", {
          tabId: "tab-old",
          role: "button",
          scopeRef: "e1",
        }),
      ),
    ).toBe("INVALID_ARGS");
    expect(failure(await execute("findElements", { tabId: "tab-old" }))).toBe(
      "INVALID_ARGS",
    );
    expect(
      failure(
        await execute("getAriaSnapshot", {
          tabId: "tab-old",
          snapshotId: "s-old",
        }),
      ),
    ).toBe("INVALID_ARGS");
  });
});
