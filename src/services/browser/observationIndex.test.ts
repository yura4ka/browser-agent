import { expect, test } from "bun:test";
import {
  indexObservation,
  type Observation,
  type ObservationNode,
  sectionRange,
} from "./observationIndex";
import { selectObservation } from "./observationRendering";

function node(
  ref: string,
  role: string,
  options: Partial<ObservationNode["entry"]> = {},
  children: ObservationNode[] = [],
): ObservationNode {
  const parent: ObservationNode = {
    entry: { ref, role, state: {}, ...options },
    children,
    depth: 1,
    partial: false,
  };
  for (const child of children) child.parent = parent;
  return parent;
}

function observation(...roots: ObservationNode[]): Observation {
  return {
    id: "s-test",
    sessionId: "test",
    wholePage: true,
    partial: false,
    index: indexObservation(roots),
    issued: new Map(),
  };
}

test("section planning follows document order and does not use a different region's heading", () => {
  const h2 = (ref: string) => node(ref, "heading", { state: { level: 2 } });
  const start = h2("e2");
  const end = h2("e7");
  const main = node("e1", "main", {}, [
    start,
    node("e3", "complementary", {}, [h2("e4")]),
    node("e5", "heading", { state: { level: 3 } }),
    node("e6", "generic", {}, [end]),
  ]);
  const capture = observation(main);
  expect(sectionRange(capture, start)).toEqual({
    level: 2,
    regionRef: "e1",
    boundaryRef: "e7",
  });
  expect(sectionRange(capture, end)?.boundaryRef).toBeUndefined();
  main.partial = true;
  expect(sectionRange(capture, start)).toBeUndefined();
});

test("search ranks exact headings above mentions and leaves ref issuance to the caller", () => {
  const paragraph = node("e1", "paragraph", {
    text: "Read the final checkpoint.",
  });
  const heading = node("e2", "heading", { name: "Final checkpoint" });
  const capture = observation(paragraph, heading);
  const matches = selectObservation("tab", capture, "cached", undefined, {
    tabId: "tab",
    text: "final checkpoint",
  });
  if (!matches.ok) throw matches.error;
  expect(matches.value.shown).toEqual([heading, paragraph]);
  expect(matches.value.content).toContain("AMBIGUOUS_TARGET");
  expect(capture.issued.size).toBe(0);
});
