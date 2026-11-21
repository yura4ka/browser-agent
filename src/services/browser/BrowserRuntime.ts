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

  constructor(
    private readonly launchOptions: LaunchOptions = { headless: false },
  ) {}

  ensureContext(): Promise<Result<BrowserContext>> {
    this.context ??= this.launch();
    return this.context;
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
    const result = await Result.fromPromise(context.value.newPage());
    return result.ok
      ? result
      : toolFailure(
          "BROWSER_ERROR",
          "new tab",
          "Check listTabs and try again if no tab was opened.",
        );
  }
}
