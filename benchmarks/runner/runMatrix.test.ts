import { expect, test } from "bun:test";
import { readOption } from "../cli";
import { benchmarkManifest } from "../scenarios/manifest";
import { runMatrixCases } from "./runMatrix";

test("runs every selected case for each site before moving to the next site", () => {
  const matrix = runMatrixCases();
  expect(new Set(matrix.map(({ label }) => label)).size).toBe(matrix.length);

  const sites = [
    "information-retrieval",
    "long-context",
    "complex-form",
    "invoice-reconciliation",
    "incident-rca",
  ];
  const models = [
    "mistralai/ministral-8b-2512",
    "google/gemma-4-31b-it",
    "qwen/qwen3.6-flash",
  ];
  const expected = sites.flatMap((site) => {
    const cases = benchmarkManifest.cases.filter(
      (entry) => entry.site === site && [0, 1, 2].includes(entry.seed),
    );
    return models.flatMap((model) => cases.map(({ id }) => `${model} / ${id}`));
  });

  expect(
    matrix.map(
      ({ args }) =>
        `${readOption(args, "model")} / ${readOption(args, "site")}-${readOption(args, "difficulty")}-${readOption(args, "seed")}`,
    ),
  ).toEqual(expected);

  expect(
    matrix.every(({ args }) => readOption(args, "provider") === "openrouter"),
  ).toBe(true);
});
