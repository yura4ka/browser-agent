/// <reference lib="dom" />

import type { ElementHandle, Page } from "playwright";
import { ariaRoles } from "./ariaRoles";
import type { SourceFact } from "./evidence";

type ElementProjection = {
  tag?: string;
  role?: string;
  type?: string;
  state?: Partial<Record<string, boolean | "mixed">>;
  allowName?: boolean;
  text?: string;
  value?: string;
  matchesRequested?: boolean;
  selectedOptions?: { label: string; value: string }[];
  password?: boolean;
  truncated?: boolean;
  retainable?: boolean;
  sourceFact?: SourceFact;
  nearbyText?: string;
  sharedNearbyText?: string;
  sectionLimit?: "bytes" | "nodes or blocks" | "section boundary changed";
};

// This function runs inside the target's frame. Only return the requested
// projection; never transfer HTML, raw passwords, or arbitrary attributes.
export function projectElement(
  element: Node,
  {
    mode,
    roles,
    expectedText,
    maskPassword,
    sourceRole,
    nearby,
    section,
  }: {
    mode: "label" | "text" | "inspect" | "section";
    roles?: readonly string[];
    expectedText?: string;
    maskPassword?: boolean;
    sourceRole?: string;
    nearby?: boolean;
    section?: { level: number; region?: Node; boundary?: Node };
  },
): ElementProjection | null {
  if (!(element instanceof Element) || !element.isConnected) return null;

  const privateSelector =
    "input[type=hidden], [hidden], [inert], [aria-hidden=true], script, style, template, noscript";
  const valueSelector = "input, textarea, select, [contenteditable]";
  const historyExcluded = `${valueSelector}, form, button, [role=button], [role=textbox], [role=combobox], [role=listbox], [role=spinbutton], [role=slider], [role=switch], [role=checkbox], [role=radio]`;

  function closest(node: Element, selector: string): Element | null {
    const match = node.closest(selector);
    if (match) return match;
    const root = node.getRootNode();
    return root instanceof ShadowRoot ? closest(root.host, selector) : null;
  }

  if (closest(element, privateSelector)) return null;

  function visible(node: Element) {
    return node.checkVisibility({
      checkOpacity: true,
      checkVisibilityCSS: true,
    });
  }

  if (mode === "section" && section) {
    const { region, boundary, level } = section;
    const root = region ?? element.ownerDocument.body;
    const landmark =
      "aside:not([role]), main:not([role]), nav:not([role]), search:not([role]), :is(header, footer):not([role], :is(article, aside, main, nav, section) *), :is(section, form):not([role]):is([aria-label], [aria-labelledby]), [role~='banner' i], [role~='complementary' i], [role~='contentinfo' i], [role~='form' i], [role~='main' i], [role~='navigation' i], [role~='region' i], [role~='search' i]";
    const block =
      "address, article, blockquote, caption, dd, div, dt, figcaption, h1, h2, h3, h4, h5, h6, li, p, pre, section, summary, td, th, [role~='heading' i], [role~='paragraph' i], [role~='listitem' i], [role~='cell' i]";
    function headingLevel(node: Element) {
      if (node.matches("[role~='heading' i]"))
        return Number(node.getAttribute("aria-level") ?? 2);
      return /^h[1-6]$/.test(node.localName) ? Number(node.localName[1]) : 0;
    }
    if (
      !(root instanceof Element) ||
      !root.isConnected ||
      !root.contains(element) ||
      !visible(element) ||
      closest(element, historyExcluded) ||
      headingLevel(element) !== level ||
      (element.closest(landmark) ?? element.ownerDocument.body) !== root
    )
      return null;
    if (
      boundary &&
      (!(boundary instanceof Element) ||
        !boundary.isConnected ||
        !root.contains(boundary) ||
        !visible(boundary) ||
        !headingLevel(boundary) ||
        headingLevel(boundary) > level ||
        !(
          element.compareDocumentPosition(boundary) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ) ||
        (boundary.closest(landmark) ?? element.ownerDocument.body) !== root)
    )
      return null;

    const parts: string[] = [];
    const encoder = new TextEncoder();
    let size = 0;
    let visited = 0;
    let text = "";
    let currentBlock: Element | null = null;
    let sectionLimit: ElementProjection["sectionLimit"];
    let reachedBoundary = !boundary;
    function commit() {
      const line = text.trim().replace(/\s+/g, " ");
      text = "";
      if (!line) return true;
      const bytes = encoder.encode(line).length + Number(parts.length > 0);
      if (size + bytes > 2048) {
        sectionLimit = "bytes";
        return false;
      }
      if (parts.length >= 48) {
        sectionLimit = "nodes or blocks";
        return false;
      }
      size += bytes;
      parts.push(line);
      return true;
    }

    const walker = root.ownerDocument.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (++visited > 2000) return NodeFilter.FILTER_ACCEPT;
          if (element.contains(node)) return NodeFilter.FILTER_REJECT;
          if (node instanceof Element) {
            if (
              node.matches(
                `${privateSelector}, ${historyExcluded}, ${landmark}, iframe, svg`,
              )
            )
              return NodeFilter.FILTER_REJECT;
            return (headingLevel(node) > 0 || node.localName === "br") &&
              visible(node)
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_SKIP;
          }
          return node.parentElement && visible(node.parentElement)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        },
      },
    );
    walker.currentNode = element;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (visited > 2000) {
        sectionLimit = "nodes or blocks";
        break;
      }
      if (node instanceof Element && node.localName !== "br") {
        const nextLevel = headingLevel(node);
        if (nextLevel <= level) {
          if (!commit()) break;
          reachedBoundary = node === boundary;
          if (!reachedBoundary) sectionLimit = "section boundary changed";
          break;
        }
        continue;
      }
      const data = node instanceof Element ? " " : (node.nodeValue ?? "");
      if (!text && data.length <= 2048 && !data.trim()) continue;
      const parent = node.parentElement;
      const nearestBlock = parent?.closest(block) ?? null;
      if (currentBlock !== nearestBlock) {
        if (!commit()) break;
        currentBlock = nearestBlock;
      }
      if (text.length + data.length > 2048) {
        sectionLimit = "bytes";
        break;
      }
      text += data;
    }
    if (!sectionLimit && !reachedBoundary)
      sectionLimit = "section boundary changed";
    if (!sectionLimit) commit();
    return {
      text: parts.join("\n"),
      retainable: !!parts.length,
      truncated: !!sectionLimit,
      sectionLimit,
    };
  }

  if (mode === "inspect") {
    const tags =
      "a article aside button details dialog div fieldset form h1 h2 h3 h4 h5 h6 iframe img input label li main nav ol option p section select span summary table tbody td textarea th tr ul".split(
        " ",
      );
    const tag = element.localName;
    const role = (element.getAttribute("role") ?? "").slice(0, 40);
    const flags = [
      "disabled",
      "required",
      "readonly",
      "expanded",
      "checked",
      "pressed",
      "selected",
      "invalid",
      "busy",
    ] as const;

    type StateKey = (typeof flags)[number] | "open" | "multiple";
    const state: Partial<Record<StateKey, boolean | "mixed">> = {};

    for (const key of flags) {
      const value = element.getAttribute(`aria-${key}`);
      if (value === "true" || value === "false") state[key] = value === "true";
      if ((key === "checked" || key === "pressed") && value === "mixed")
        state[key] = value;
    }

    if (element instanceof HTMLInputElement) {
      if (element.type === "checkbox" || element.type === "radio")
        state.checked = element.checked;
      state.required = element.required;
      state.readonly = element.readOnly;
    }

    if (element.matches(":disabled")) state.disabled = true;
    if (element instanceof HTMLOptionElement) state.selected = element.selected;
    if (element instanceof HTMLDetailsElement) state.open = element.open;
    if (element instanceof HTMLSelectElement) state.multiple = element.multiple;

    const metadata = {
      tag: tags.includes(tag) ? tag : "other",
      ...(roles?.includes(role) ? { role } : {}),
      // The IDL property is a browser-normalized input type, not the raw attribute.
      ...(element instanceof HTMLInputElement ? { type: element.type } : {}),
      state,
    };

    if (
      !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      return metadata;

    if (element instanceof HTMLSelectElement) {
      const selectedOptions = [];
      let truncated = element.selectedOptions.length > 10;
      for (let i = 0; i < Math.min(element.selectedOptions.length, 10); i++) {
        const option = element.selectedOptions[i];
        if (!option) break;
        const { label, value } = option;
        truncated ||= label.length > 80 || value.length > 80;
        selectedOptions.push({
          label: prefix(label, 80),
          value: prefix(value, 80),
        });
      }
      return {
        ...metadata,
        selectedOptions,
        ...(truncated ? { truncated } : {}),
      };
    }

    let value: string;
    if (element instanceof HTMLInputElement) {
      if (
        !/^(text|search|tel|url|email|password|number|date|datetime-local|month|time|week|color|range)$/.test(
          element.type,
        )
      )
        return metadata;
      value = element.value;
    } else if (element instanceof HTMLTextAreaElement) {
      value = element.value;
    } else if (element instanceof HTMLElement && element.isContentEditable) {
      value = element.innerText;
    } else {
      return metadata;
    }

    const password =
      maskPassword ||
      (element instanceof HTMLInputElement && element.type === "password");
    return {
      ...metadata,
      value: password ? "<password hidden>" : prefix(value, 240),
      ...(!password && value.length > 240 ? { truncated: true } : {}),
      ...(expectedText !== undefined
        ? { matchesRequested: value === expectedText, password }
        : {}),
    };
  }

  function prefix(text: string, limit: number) {
    // Avoid returning a dangling high surrogate at the truncation boundary.
    return text.length > limit
      ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")
      : text;
  }

  if (mode === "label") {
    if (
      element.namespaceURI === "http://www.w3.org/2000/svg" &&
      element.localName !== "svg"
    )
      return null;

    const labelledBy = element.getAttribute("aria-labelledby") ?? "";
    const explicitLabel =
      !labelledBy && !!element.getAttribute("aria-label")?.trim();
    const editable = closest(element, "[contenteditable]");

    if (editable && (editable !== element || !explicitLabel))
      return { allowName: false, text: "" };

    if (
      !explicitLabel &&
      element.matches("input:is([type=button], [type=submit], [type=reset])")
    )
      return { allowName: false, text: "" };

    // Accessible names of containers or indirection through aria-labelledby
    // can include content from a nested field. Suppress these conservatively.
    function labelContainsValues(label: Element): boolean {
      if (closest(label, valueSelector)) return true;
      const fields = label.querySelectorAll(valueSelector);
      return (
        fields.length > 1 || (fields.length === 1 && fields[0] !== element)
      );
    }

    const labels =
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLButtonElement
        ? element.labels
        : null;

    const allowName =
      explicitLabel ||
      (!element.querySelector(valueSelector) &&
        !Array.from(labels ?? []).some(labelContainsValues) &&
        labelledBy.length <= 1024 &&
        labelledBy.split(/\s+/).every((id) => {
          if (!id) return true;
          const root = element.getRootNode();
          const label =
            root instanceof ShadowRoot || root instanceof Document
              ? root.getElementById(id)
              : null;
          return !label || !labelContainsValues(label);
        }));

    let text = "";

    if (
      !closest(element, valueSelector) &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    ) {
      for (
        let child = element.firstChild, count = 0;
        child && count < 64 && text.length < 240;
        child = child.nextSibling, count++
      ) {
        if (child.nodeType === Node.TEXT_NODE)
          text += ` ${(child.nodeValue ?? "").slice(0, 240 - text.length)}`;
      }
    }

    return {
      allowName,
      text: text.trim(),
      sourceFact: structuredFact(element),
      ...(nearby ? nearbyLabel(element) : {}),
    };
  }

  function nearbyLabel(control: Element) {
    const selector =
      "input:not([type=hidden]), textarea, select, button, [role=textbox], [role=combobox], [role=checkbox], [role=radio], [role=button], [role=switch]";
    const wrapper = control.parentElement;
    if (
      !wrapper ||
      wrapper.childNodes.length > 12 ||
      !control.matches(selector) ||
      !visible(control)
    )
      return;
    let label: Element | undefined;
    let count = 0;
    for (const child of Array.from(wrapper.childNodes)) {
      if (
        child.nodeType === Node.TEXT_NODE &&
        ((child.nodeValue?.length ?? 0) > 120 || child.nodeValue?.trim())
      )
        return;
      if (
        !(child instanceof Element) ||
        child.matches(privateSelector) ||
        !visible(child)
      )
        continue;
      if (child.matches(selector)) {
        count++;
        continue;
      }
      if (
        label ||
        !child.matches("span, label:not([for])") ||
        closest(child, valueSelector) ||
        child.querySelector(`${valueSelector}, ${selector}`)
      )
        return;
      label = child;
    }
    if (!label || !count) return;
    const { text, truncated } = visibleText(label, 80, 20);
    if (!text || truncated) return;
    return count === 1 ? { nearbyText: text } : { sharedNearbyText: text };
  }

  function structuredFact(element: Element): SourceFact | undefined {
    if (!sourceRole) return;
    const safeText = (node: Element) => {
      if (
        closest(node, `${privateSelector}, ${historyExcluded}`) ||
        node.querySelector(historyExcluded)
      )
        return;
      const { text, truncated } = visibleText(node, 384, 96);
      if (text && !truncated) return text;
    };

    if (sourceRole === "paragraph" || sourceRole === "heading") {
      const text = safeText(element);
      if (text) return { kind: "paragraph", text };
    }

    if (sourceRole === "term" && element.localName === "dt") {
      const sibling = element.nextElementSibling;
      // Only keep an unambiguous HTML term/definition pair.
      if (
        sibling?.localName !== "dd" ||
        sibling.nextElementSibling?.localName === "dd" ||
        element.previousElementSibling?.localName === "dt" ||
        !element.closest("dl")
      )
        return;
      const term = safeText(element);
      const definition = safeText(sibling);
      if (term && definition) return { kind: "definition", term, definition };
    }

    if (
      sourceRole === "row" &&
      element instanceof HTMLTableRowElement &&
      element.cells.length > 1 &&
      element.cells.length <= 6
    ) {
      const cells = Array.from(element.cells, safeText);
      if (cells.every((cell) => cell !== undefined))
        return { kind: "row", cells };
    }
  }

  function visibleText(root: Element, limit: number, nodeLimit: number) {
    let text = "";
    let visited = 0;
    const walker = root.ownerDocument.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (++visited > nodeLimit) return NodeFilter.FILTER_ACCEPT;
          if (node instanceof Element) {
            return node.matches(`${privateSelector}, ${valueSelector}, svg`)
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_SKIP;
          }
          return node.parentElement && visible(node.parentElement)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        },
      },
    );

    for (
      let node = walker.nextNode();
      node && visited <= nodeLimit && text.length <= limit;
      node = walker.nextNode()
    ) {
      text += ` ${(node.nodeValue ?? "").slice(0, limit + 1 - text.length)}`;
    }
    return {
      text: text.trim().replace(/\s+/g, " "),
      truncated: visited > nodeLimit || text.length > limit,
    };
  }

  if (closest(element, valueSelector)) return { text: "", truncated: false };
  return {
    ...visibleText(element, 2048, 2000),
    retainable:
      !closest(element, historyExcluded) &&
      !element.querySelector(historyExcluded),
  };
}

const utf8 = new TextEncoder();
export const utf8Length = (text: string) => utf8.encode(text).length;

export function readElementState(
  handle: ElementHandle,
  options?: { expectedText: string; maskPassword: boolean },
) {
  return handle.evaluate(projectElement, {
    mode: "inspect",
    roles: ariaRoles,
    ...options,
  } as const);
}

export async function inspectElement(handle: ElementHandle) {
  const fields = await readElementState(handle);
  if (!fields) return null;

  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(fields)) {
    if (
      utf8Length(JSON.stringify({ ...output, [key]: value, truncated: true })) >
      2048
    ) {
      return JSON.stringify({ ...output, truncated: true });
    }
    output[key] = value;
  }

  return JSON.stringify(output);
}

export async function readVisibleText(handle: ElementHandle) {
  const value = await handle.evaluate(projectElement, {
    mode: "text",
  } as const);

  if (!value || value.truncated === undefined || value.text === undefined)
    return null;

  const notice =
    "\n[truncated; use findElements to locate a smaller element, then read its ref with getTextContent]";
  const truncated = value.truncated || utf8Length(value.text) > 2048;
  const text = truncated
    ? clipUtf8(value.text, 2048 - utf8Length(notice))
    : value.text;

  return {
    content: truncated ? text + notice : text,
    excerpt: value.retainable && text ? { text, truncated } : undefined,
  };
}

export async function readSectionText(
  page: Page,
  heading: ElementHandle,
  {
    level,
    regionRef,
    boundaryRef,
  }: {
    level: number;
    regionRef?: string;
    boundaryRef?: string;
  },
) {
  let region: ElementHandle | undefined;
  let boundary: ElementHandle | undefined;
  try {
    if (regionRef)
      region = await page.getByRef(regionRef).elementHandle({ timeout: 400 });
    if (boundaryRef)
      boundary = await page
        .getByRef(boundaryRef)
        .elementHandle({ timeout: 400 });
    const value = await heading.evaluate(projectElement, {
      mode: "section",
      section: { level, region, boundary },
    } as const);
    if (value?.text === undefined) return null;
    const { sectionLimit } = value;
    const notice = sectionLimit
      ? `[Section truncated: ${sectionLimit}. Use findElements for a narrower field or read a lower heading.]`
      : undefined;
    let text = value.text;
    while (notice && text && utf8Length(text) + 1 + utf8Length(notice) > 2048) {
      text = text.slice(0, Math.max(0, text.lastIndexOf("\n")));
    }
    return {
      content: notice ? [text, notice].filter(Boolean).join("\n") : text,
      excerpt:
        value.retainable && text
          ? { text, truncated: !!sectionLimit }
          : undefined,
    };
  } finally {
    await Promise.allSettled([region?.dispose(), boundary?.dispose()]);
  }
}

export function clipUtf8(text: string, limit: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += utf8Length(char);
    if (used > limit) break;
    end += char.length;
  }
  return text.slice(0, end);
}
