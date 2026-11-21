import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BrowserContext } from "playwright";
import type { Result } from "@/core/Result";
import { ToolFailure } from "@/core/toolFailure";
import { createBrowserToolManager } from "@/tools/tools/browser";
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
  const entries: { role: string; ref?: string; name?: string; path: string }[] =
    lines;
  return {
    text,
    snapshotId: header.snapshotId as string,
    status: header.status,
    truncated: header.truncated,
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

  test("scopes duplicate names and acts on iframe refs without refreshing other refs", async () => {
    const { page, tabId } = await fixture(`
      <section aria-label="North"><button onclick="this.textContent='North clicked'">Save [1]</button></section>
      <section aria-label="South"><button onclick="this.textContent='South clicked'">Save [1]</button></section>
      <iframe srcdoc="<button onclick=&quot;this.textContent='Frame clicked'&quot;>Frame save</button>"></iframe>`);
    const frameButton = page.frameLocator("iframe").getByRole("button");
    await frameButton.waitFor();

    const overview = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    const { snapshotId } = overview;
    const both = observation(
      await browser.findElements(first, { tabId, text: "[1]", role: "button" }),
    );
    expect(both.status).toBe("AMBIGUOUS_TARGET");
    expect(both.snapshotId).toBe(snapshotId);
    expect(new Set(both.entries.map((entry) => entry.path)).size).toBe(2);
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
    value(
      await browser.click(first, {
        tabId,
        snapshotId,
        ref: overview.byName("Frame save"),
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
    expect(await frameButton.innerText()).toBe("Frame clicked");
    await page.close();
  });

  test("stales refs after refresh, navigation, iframe navigation, detach or close", async () => {
    const { page, tabId } = await fixture(
      `<button>Same</button><iframe srcdoc="<button>Inner</button>"></iframe>`,
    );
    await page.frameLocator("iframe").getByRole("button").waitFor();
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
    const innerTarget = {
      tabId,
      snapshotId: newer.snapshotId,
      ref: newer.byName("Inner"),
    };
    await page
      .locator("iframe")
      .evaluate((frame) =>
        frame.setAttribute("srcdoc", "<button>Replacement</button>"),
      );
    await page
      .frameLocator("iframe")
      .getByRole("button", { name: "Replacement" })
      .waitFor();
    expect(failure(await browser.click(first, innerTarget))).toBe("STALE_REF");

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

  test("bounds overview entries, never issues omitted refs, and search can retrieve one", async () => {
    const { page, tabId } = await fixture(`
      <main>${Array.from({ length: 160 }, (_, i) => `<button>Entry ${i}</button>`).join("")}</main>`);
    const overview = observation(
      await browser.getAriaSnapshot(first, { tabId }),
    );
    expect(overview.truncated).toBe(true);
    expect(overview.entries.length).toBeLessThanOrEqual(110);
    expect(Buffer.byteLength(overview.text)).toBeLessThanOrEqual(7200);
    expect(overview.text).not.toContain("Entry 159");
    const last = observation(
      await browser.findElements(first, { tabId, text: "Entry 159" }),
    );
    const ref = last.byName("Entry 159");
    expect(last.snapshotId).toBe(overview.snapshotId);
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
        type: "label",
        label: "Second",
      }),
    );
    expect(await page.getByLabel("Choice").inputValue()).toBe("Second");
    expect(failure(await browser.click(first, target("Disabled")))).toBe(
      "NOT_ACTIONABLE",
    );
    await page.close();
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
    expect(long).toContain("[truncated");
    expect(long).not.toContain("\uFFFD");
    expect(
      `${view.text}\n${details}\n${password}\n${text}\n${long}`,
    ).not.toMatch(/private-|<script|<path|onclick|data-private/);
    expect(text).toContain("Public link");
    await page.close();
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
