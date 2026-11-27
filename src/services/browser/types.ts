import type { Page } from "playwright";
import type { SessionContext } from "@/core/session";

export type BrowserSessionContext = SessionContext;

export type ElementTarget = { tabId: string; snapshotId: string; ref: string };

export type TextReadTarget = ElementTarget & { mode?: "element" | "section" };

export type ObservationTarget = {
  tabId: string;
  scopeRef?: string;
  snapshotId?: string;
};

export type ElementSearch = ObservationTarget & {
  text?: string;
  role?: string;
};

export type BrowserTab = {
  id: string;
  origin: "agent" | "user";
  createdBySessionId?: string;
  page: Page;
};

export type TabInfo = {
  id: string;
  url: string;
  title: string;
  origin: "agent" | "user";
};

export type BrowserSelectOption = {
  label?: string;
  value?: string;
  index?: number;
};

export type ElementScreenshotOptions = {
  animations?: "disabled" | "allow";
  timeout?: number;
};

export type PageScreenshotOptions = ElementScreenshotOptions & {
  clip?: { x: number; y: number; width: number; height: number };
  fullPage?: boolean;
};
