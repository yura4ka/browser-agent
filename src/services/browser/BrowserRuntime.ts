import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import {
  type BrowserContext,
  chromium,
  devices,
  type LaunchOptions,
  type Page,
} from "playwright";
import { Result } from "@/core/Result";
import { toolFailure } from "@/core/toolFailure";

export class BrowserRuntime {
  private context: Promise<Result<BrowserContext>> | undefined;
  private browserContext: BrowserContext | undefined;
  private blocker: Promise<PlaywrightBlocker> | undefined;

  constructor(
    private readonly launchOptions: LaunchOptions = { headless: false },
  ) {}

  ensureContext(): Promise<Result<BrowserContext>> {
    this.context ??= this.launch();
    return this.context;
  }

  async close(): Promise<void> {
    const context = await this.context;
    if (context?.ok) await context.value.browser()?.close();
  }

  private getBlocker(): Promise<PlaywrightBlocker> {
    if (this.blocker) return this.blocker;

    this.blocker = PlaywrightBlocker.fromPrebuiltAdsOnly(fetch).catch(
      (error) => {
        this.blocker = undefined;
        throw error;
      },
    );

    return this.blocker;
  }

  private async launch(): Promise<Result<BrowserContext>> {
    try {
      const browser = await chromium.launch(this.launchOptions);

      try {
        const context = await browser.newContext({
          ...devices["Desktop Chrome"],
          viewport: null,
          deviceScaleFactor: undefined,
        });
        context.setDefaultTimeout(5000);
        context.once("close", () => {
          this.context = undefined;
          this.browserContext = undefined;
        });
        this.browserContext = context;
        return Result.Ok(context);
      } catch (error) {
        await browser.close().catch(() => undefined);
        throw error;
      }
    } catch {
      this.context = undefined;
      return toolFailure(
        "BROWSER_ERROR",
        "browser context",
        "Check that the browser is available before trying again.",
      );
    }
  }

  listLivePages(): Page[] {
    return (
      this.browserContext?.pages().filter((page) => !page.isClosed()) ?? []
    );
  }

  async createPage(): Promise<Result<Page>> {
    const context = await this.ensureContext();
    if (!context.ok) return context;

    const result = await Result.fromPromise(
      (async () => {
        const page = await context.value.newPage();
        try {
          const blocker = await this.getBlocker();
          await blocker.enableBlockingInPage(page);
        } catch {
          // Ad blocking is optional; keep the tab usable if setup fails.
        }
        return page;
      })(),
    );

    return result.ok
      ? result
      : toolFailure(
          "BROWSER_ERROR",
          "new tab",
          "Check listTabs and try again if no tab was opened.",
        );
  }
}
