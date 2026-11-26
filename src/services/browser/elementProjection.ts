/// <reference lib="dom" />

import type { ElementHandle } from "playwright";
import { ariaRoles } from "./ariaRoles";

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
  truncated?: boolean;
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
  }: {
    mode: "label" | "text" | "inspect";
    roles?: readonly string[];
    expectedText?: string;
    maskPassword?: boolean;
  },
): ElementProjection | null {
  if (!(element instanceof Element) || !element.isConnected) return null;

  const privateSelector =
    "input[type=hidden], [hidden], [inert], [aria-hidden=true], script, style, template, noscript";
  const valueSelector = "input, textarea, select, [contenteditable]";

  function closest(node: Element, selector: string): Element | null {
    const match = node.closest(selector);
    if (match) return match;
    const root = node.getRootNode();
    return root instanceof ShadowRoot ? closest(root.host, selector) : null;
  }

  if (closest(element, privateSelector)) return null;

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
        ? { matchesRequested: value === expectedText }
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

    return { allowName, text: text.trim() };
  }

  if (closest(element, valueSelector)) return { text: "", truncated: false };

  let text = "";
  let visited = 0;

  const walker = element.ownerDocument.createTreeWalker(
    element,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (++visited > 2000) return NodeFilter.FILTER_ACCEPT;
        if (node instanceof Element) {
          return node.matches(`${privateSelector}, ${valueSelector}, svg`)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        }
        return node.parentElement?.checkVisibility({
          checkOpacity: true,
          checkVisibilityCSS: true,
        })
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    },
  );

  for (
    let node = walker.nextNode();
    node && visited <= 2000 && text.length <= 2048;
    node = walker.nextNode()
  ) {
    text += ` ${(node.nodeValue ?? "").slice(0, 2049 - text.length)}`;
  }

  return { text: text.trim(), truncated: visited > 2000 || text.length > 2048 };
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
  const text = value.text.replace(/\s+/g, " ");

  if (!value.truncated && utf8Length(text) <= 2048) return text;

  const bytes = utf8.encode(text).subarray(0, 2048 - utf8Length(notice));

  return new TextDecoder().decode(bytes).replace(/\uFFFD$/, "") + notice;
}
