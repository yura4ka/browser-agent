import { expect, test } from "bun:test";
import { readOption } from "../cli";
import { benchmarkManifest } from "../scenarios/manifest";
import { runMatrixCases } from "./runMatrix";

test("includes every requested case except the completed run", () => {
  const matrix = runMatrixCases();
  expect(matrix).toHaveLength(134);
  expect(new Set(matrix.map(({ label }) => label)).size).toBe(134);

  for (const [model, count] of [
    ["mistralai/ministral-8b-2512", 44],
    ["google/gemma-4-31b-it", 45],
    ["qwen/qwen3.6-flash", 45],
  ] as const) {
    const runs = matrix.filter(
      ({ args }) => readOption(args, "model") === model,
    );
    expect(runs).toHaveLength(count);
    const expected = benchmarkManifest.cases
      .filter(({ seed }) => [0, 1, 2].includes(seed))
      .filter(
        ({ id }) =>
          model !== "mistralai/ministral-8b-2512" ||
          id !== "information-retrieval-easy-0",
      )
      .map(({ id }) => id);
    expect(
      runs.map(
        ({ args }) =>
          `${readOption(args, "site")}-${readOption(args, "difficulty")}-${readOption(args, "seed")}`,
      ),
    ).toEqual(expected);
  }

  expect(
    matrix.every(({ args }) => readOption(args, "provider") === "openrouter"),
  ).toBe(true);
});
