import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@/agent/types";
import { Result } from "@/core/Result";
import { BrowserRuntime } from "@/services/browser/BrowserRuntime";
import { selectBenchmarkCase } from "../scenarios/manifest";
import { RunSummarySchema, ScoreOutputSchema } from "../schemas";
import { runBenchmark } from "./runBenchmark";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "browser-benchmark-run-"));
  tempDirs.push(dir);

  return dir;
}

function getExpectedAnswer(): string {
  const benchmarkCase = selectBenchmarkCase({
    site: "information-retrieval",
    difficulty: "easy",
    seed: 0,
  });
  const score = benchmarkCase?.scoring[0];

  if (score?.type !== "exact") {
    throw new Error(
      "Expected information retrieval case to use exact scoring.",
    );
  }

  return score.expected;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("runBenchmark", () => {
  test.each([
    "completed",
    "failed",
    "timeout",
  ] as const)("writes %s artifacts before closing the browser", async (status) => {
    const outputDir = await createTempDir();
    const finalAnswer = getExpectedAnswer();
    const browserRuntime = new BrowserRuntime();
    let summaryWasWritten = false;
    const close = spyOn(browserRuntime, "close").mockImplementation(
      async () => {
        const [runDir] = await readdir(outputDir);
        if (runDir) {
          summaryWasWritten = await Bun.file(
            join(outputDir, runDir, "summary.json"),
          ).exists();
        }
      },
    );
    const result = await runBenchmark(
      [
        "--provider",
        "mock-provider",
        "--model",
        "mock-model",
        "--site",
        "information-retrieval",
        "--difficulty",
        "easy",
        "--seed",
        "0",
        "--port",
        "0",
        "--output-dir",
        outputDir,
        "--timeout-ms",
        status === "timeout" ? "100" : "120000",
      ],
      {
        browserRuntime,
        createApp: () => ({
          init: async () => {
            if (status === "failed") throw new Error("app init failed");
          },
          selectModel: () => Result.Ok(undefined),
          chat: async function* (_prompt, signal): AsyncGenerator<AgentEvent> {
            if (status === "timeout") {
              if (signal && !signal.aborted) {
                await new Promise<void>((resolve) => {
                  signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
              }
              yield { type: "error", error: "Aborted" };
              return;
            }
            yield { type: "assistant-text", text: "\n</think>\n\n" };
            yield {
              type: "tool-call",
              call: { callId: "1", toolName: "browser_navigate", args: {} },
            };
            yield { type: "assistant-text", text: "Reading the page." };
            yield {
              type: "tool-call",
              call: {
                callId: "2",
                toolName: "browser_get_aria_snapshot",
                args: {},
              },
            };
            yield { type: "assistant-text", text: finalAnswer.slice(0, 5) };
            yield { type: "assistant-text", text: finalAnswer.slice(5) };
            yield { type: "done" };
          },
        }),
      },
    );

    expect(result.status).toBe(status);
    expect(close).toHaveBeenCalledTimes(1);
    expect(summaryWasWritten).toBe(true);

    const score = ScoreOutputSchema.parse(
      JSON.parse(await readFile(join(result.runDir, "score.json"), "utf-8")),
    );
    const summary = RunSummarySchema.parse(
      JSON.parse(await readFile(join(result.runDir, "summary.json"), "utf-8")),
    );
    const events = await readFile(join(result.runDir, "events.jsonl"), "utf-8");

    expect(result.score).toEqual(score);
    expect(score.passed).toBe(status === "completed");
    expect(summary.status).toBe(status);
    expect(summary.score).toEqual(score);
    if (status === "completed") {
      expect(score.finalAnswer).toBe(finalAnswer);
      expect(events).toContain('"type":"assistant-text"');
      expect(events).toContain("</think>");
      expect(events).toContain('"type":"done"');
    } else {
      expect(score.finalAnswer).toBeUndefined();
    }
  });
});
