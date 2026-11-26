import { benchmarkManifest } from "../scenarios/manifest";

const models = [
  "mistralai/ministral-8b-2512",
  "google/gemma-4-31b-it",
  "qwen/qwen3.6-flash",
];
const seeds = new Set([0, 1, 2]);
const timeoutMs = 300_000;
const watchdogMs = timeoutMs + 30_000;
const betweenRunsMs = 5_000;
const modelOrSiteChangeMs = 10_000;

export function runMatrixCases() {
  const casesBySite = Map.groupBy(
    benchmarkManifest.cases.filter(
      ({ seed }) => seeds.has(seed),
    ),
    ({ site }) => site,
  );

  return Array.from(casesBySite)
    .flatMap(([site, cases]) =>
      models.flatMap((model) =>
        cases.map(({ difficulty, seed }) => ({
          model,
          site,
          seed,
          difficulty,
          label: `${model} / ${site} / ${difficulty} / seed ${seed}`,
          args: [
            "--provider",
            "openrouter",
            "--model",
            model,
            "--site",
            site,
            "--difficulty",
            difficulty,
            "--seed",
            String(seed),
            "--port",
            "0",
            "--timeout-ms",
            String(timeoutMs),
          ],
        })),
      ),
    );
}

async function runMatrix(args: string[]): Promise<number> {
  if (args.some((arg) => arg !== "--dry-run")) {
    console.error("Usage: bun run bench:matrix [--dry-run]");
    return 1;
  }

  const matrix = runMatrixCases();
  if (args.includes("--dry-run")) {
    console.log(`${matrix.length} benchmark runs planned:`);
    for (const run of matrix) {
      console.log(`bun run bench:run ${run.args.join(" ")}`);
    }
    return 0;
  }

  const failures: string[] = [];
  for (const [
    index,
    { model, site, label, args: runArgs },
  ] of matrix.entries()) {
    const previous = matrix[index - 1];
    if (previous) {
      const delayMs =
        model !== previous.model || site !== previous.site
          ? modelOrSiteChangeMs
          : betweenRunsMs;
      console.log(`Waiting ${delayMs / 1000}s before the next run...`);
      await Bun.sleep(delayMs);
    }

    console.log(`\n[${index + 1}/${matrix.length}] ${label}`);
    let failure: string;
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "run",
          `${import.meta.dir}/runBenchmark.ts`,
          ...runArgs,
        ],
        {
          stdout: "inherit",
          stderr: "inherit",
          timeout: watchdogMs,
          killSignal: "SIGKILL",
        },
      );
      const exitCode = await child.exited;
      if (exitCode === 0) continue;
      failure =
        child.signalCode === "SIGKILL"
          ? `killed (watchdog limit: ${watchdogMs / 1000}s)`
          : `runner exited with ${child.signalCode ?? exitCode}`;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    console.error(`Run error: ${failure}`);
    failures.push(`${label}: ${failure}`);
  }

  console.log(
    `\nMatrix finished: ${matrix.length - failures.length}/${matrix.length} runs completed, ${failures.length} runner errors.`,
  );
  for (const failure of failures) console.error(`- ${failure}`);
  return failures.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await runMatrix(Bun.argv.slice(2));
}
