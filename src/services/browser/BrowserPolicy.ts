import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";
import type { TabAccessStore } from "./TabAccessStore";
import type { BrowserSessionContext, BrowserTab } from "./types";

export class BrowserPolicy {
  constructor(private readonly accessStore: TabAccessStore) {}

  canOpenUrl(session: BrowserSessionContext, url: string): Result<void> {
    const urlHref = Result.wrap(() => new URL(url).href);
    if (Result.isErr(urlHref))
      return toolFailure(
        "INVALID_ARGS",
        "url",
        "Pass a valid URL from getNavigationPolicy.",
      );

    for (const rule of session.config.preferences.allowedUrls) {
      const ruleHref = Result.wrap(() => new URL(rule).href);
      if (Result.isOk(ruleHref) && urlHref.value === ruleHref.value) {
        return Result.Ok(undefined);
      }
    }

    return toolFailure(
      "ACCESS_DENIED",
      "url",
      "Choose an allowed URL from getNavigationPolicy or ask the user.",
    );
  }

  canAccessTab(
    session: BrowserSessionContext,
    browserPage: BrowserTab,
  ): Result<void> {
    if (browserPage.createdBySessionId === session.sessionId) {
      return Result.Ok(undefined);
    }

    if (this.accessStore.isGranted(session.sessionId, browserPage.id)) {
      return Result.Ok(undefined);
    }

    if (
      session.config.preferences.autoAllowAllTabs &&
      browserPage.origin === "user"
    ) {
      return Result.Ok(undefined);
    }

    return toolFailure(
      "ACCESS_DENIED",
      "tabId",
      "Stop or ask the user for access to the tab.",
    );
  }
}
