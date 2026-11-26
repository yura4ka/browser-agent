# Browser Benchmark Suite

This directory contains the in-repository benchmark suite for evaluating browser agents on information retrieval, long context, and complex form tasks.

## Current Status

Phases 1 through 7 provide deterministic scenario serving, seeded benchmark cases, single-run execution, scoring, metrics, aggregation, and starter analysis tooling.

## Categories

| Category | Goal |
| --- | --- |
| `information-retrieval` | Navigate a small site and return a specific fact. |
| `long-context` | Read longer page content and answer factual questions. |
| `complex-form` | Complete a multi-control form with validation and dynamic state. |
| `invoice-reconciliation` | Reconcile a realistic invoice by combining invoice details, vendor data, policy rules, and a final submission. |
| `incident-rca` | Complete a realistic enterprise incident RCA from long timeline, ticket, deployment, and runbook context. |

## Difficulties

| Difficulty | Accessibility Shape |
| --- | --- |
| `easy` | Clear labels, semantic controls, direct navigation, minimal distractors. |
| `medium` | More content, mild indirection, modals or delayed validation, moderate distractors. |
| `hard` | Degraded but fair accessibility, custom controls, less direct navigation, more distractors. |

## Rendering Policy

Benchmark pages should be generated with plain TypeScript server-side render helpers. Do not add React, JSX, hydration, or a frontend build step for initial scenarios.

CSS must be functional only. Use CSS for hide/show behavior, loading spinners, disabled/selected/error states, required interaction layout, and task-required animations. Avoid decorative styling, themes, and visual polish that could become an accidental benchmark variable.

## Manual Preview

Serve one scenario variant with:

```sh
bun run bench:serve --site information-retrieval --difficulty easy --seed 0 --port 3012
```

Then open `http://localhost:3012/` manually. Manual preview must not run the agent, create sessions, or write benchmark result artifacts.

Previewable cases are all combinations below with seeds `0`, `1`, and `2`:

| Site | Difficulty | Seeds |
| --- | --- | --- |
| `information-retrieval` | `easy`, `medium`, `hard` | `0`, `1`, `2` |
| `long-context` | `easy`, `medium`, `hard` | `0`, `1`, `2` |
| `complex-form` | `easy`, `medium`, `hard` | `0`, `1`, `2` |
| `invoice-reconciliation` | `easy`, `medium`, `hard` | `0`, `1`, `2` |
| `incident-rca` | `easy`, `medium`, `hard` | `0`, `1`, `2` |

Captured form interactions for the active preview are available at `http://localhost:3012/capture?format=json`.

## Single Run

Execute exactly one benchmark run with:

```sh
bun run bench:run --provider openrouter --model <model-id> --site information-retrieval --difficulty easy --seed 0 --port 3012
```

The runner should write one isolated run directory under `data/benchmark-runs/`. Larger matrices and repeated experiments should invoke the single-run command repeatedly from external orchestration.

Useful optional arguments:

| Argument | Default | Purpose |
| --- | --- | --- |
| `--timeout-ms` | `120000` | Wall-clock timeout for the agent run. |
| `--max-iterations` | agent default | Optional agent iteration cap. |
| `--output-dir` | `data/benchmark-runs` | Parent directory for isolated run artifacts. |

The runner injects a benchmark-only config where `allowedUrls` contains exactly the selected entry URL, starts the selected site in-process, and stores sessions under `<run-dir>/sessions` instead of normal `data/sessions`.

## Repetitions And Aggregation

`bench:run` intentionally executes exactly one run. To run the bundled OpenRouter matrix, use:

```sh
bun run bench:matrix --dry-run
bun run bench:matrix
```

The matrix runs `mistralai/ministral-8b-2512`, `google/gemma-4-31b-it`, and `qwen/qwen3.6-flash` against every site and difficulty for seeds `0`, `1`, and `2`. It permanently skips the already completed `mistralai/ministral-8b-2512` / `information-retrieval` / `easy` / seed `0` case, leaving 134 runs. It does not automatically skip other runs from earlier invocations.

Runs are sequential, with a fresh local port and browser per run. The runner closes the browser after recording results and prints the status, score, final answer (if present), elapsed time, and artifact directory. Each run gets a two-minute agent timeout and a 150-second subprocess watchdog. The matrix continues after runner errors and exits nonzero if any occurred; an incorrect answer is a scored result, not a runner error.

For other matrices, invoke `bench:run` repeatedly and vary `--site`, `--difficulty`, `--seed`, model, or provider per command.

Aggregate existing run directories with:

```sh
bun run bench:aggregate --dir data/benchmark-runs
```

The aggregate output is TSV grouped by provider, model, site, difficulty, and seed. It reports run count, success rate, mean normalized score, score standard deviation, median latency, tokens, and cost.

Write flattened JSONL for Python or notebook analysis with:

```sh
bun run bench:aggregate --dir data/benchmark-runs --jsonl data/benchmark-runs/runs.jsonl
```

Additional analysis workflow documentation and a dependency-free Python starter live in `benchmarks/analysis/README.md`.

## Output Files

Planned run artifacts include:

| File | Purpose |
| --- | --- |
| `events.jsonl` | Timestamped agent and runner events for one run. |
| `summary.json` | Run status, identifiers, elapsed time, and aggregate metrics. |
| `score.json` | Total score, max score, pass/fail, and per-check results. |
| `sessions/` | Isolated benchmark session storage for the run. |

`score.json` is produced for completed and failed runs. Failed, timed-out, or aborted answer-based runs record missing final answers explicitly instead of omitting score data.

Supported scoring strategies are exact normalized match, contains-all, regex, composite, and form-submission payload matching.

`summary.json` includes event counts, tool call counts by tool name, failed tool call count, navigation attempts, screenshot usage, HTML/ARIA usage, token usage, and cost when session usage is available.

## Development Checks

Run the repository checks before finishing benchmark work:

```sh
bunx tsc --noEmit
bun run check:write
bun run check
```
