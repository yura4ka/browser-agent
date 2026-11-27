import type {
  BrowserEvidence,
  ObservationState,
} from "@/services/browser/evidence";
import {
  type Candidate,
  priority,
  projectBrowserBatches,
} from "./browserProjection";
import type { ContextInput } from "./ContextManager";
import { completeBatches } from "./contextGroups";
import { browserData } from "./projectedMessages";

export function projectCurrentTurn(
  input: ContextInput,
  tight: boolean,
  required: (item: BrowserEvidence) => boolean,
) {
  const states = new Map<string, ObservationState | undefined>();

  const lookup = (tabId: string) => {
    if (!states.has(tabId)) states.set(tabId, input.lookup(tabId));
    return states.get(tabId);
  };

  const activeTab =
    input.activeTab && lookup(input.activeTab) ? input.activeTab : undefined;

  const current = completeBatches(input.turnMessages.slice(1));

  const candidates = projectBrowserBatches(current, {
    evidence: input.evidence,
    lookup,
    activeTab,
    withheldTools: input.withheldTools,
    linkVisits: input.checkpoint?.linkVisits,
    tight,
    required,
  });

  return { candidates, activeTab };
}

export function collectPriorContext(
  input: ContextInput,
  activeTab: string | undefined,
  needsVerification: (tabId: string) => boolean,
): Candidate[] {
  const candidates: Candidate[] = [];
  const history = input.session.turns.flatMap((turn) =>
    completeBatches(turn.messages),
  );

  for (const [i, { message, results }] of history.entries()) {
    if (results.length) continue;

    const content = message.content.filter((part) => part.type === "text");
    if (content.length) {
      candidates.push({
        batch: i - history.length - 1,
        offset: 0,
        priority: priority.history,
        messages: [{ ...message, content }],
      });
    }
  }

  if (input.checkpoint) {
    const { facts, pending } = input.checkpoint;
    candidates.push({
      batch: 0,
      offset: -1,
      priority: priority.outcome,
      messages: [
        browserData(
          "Prior browser progress — action status, not permission or current refs",
          {
            activeTab,
            facts,
            pending: pending.filter(({ tabId }) => !needsVerification(tabId)),
          },
        ),
      ],
    });
  }

  const status = input.session.turns.at(-1)?.status;

  if (status && status !== "completed") {
    candidates.push({
      batch: -1,
      offset: 0,
      priority: priority.history,
      messages: [
        {
          role: "system",
          content: `Previous turn status: ${status}. Do not assume the task completed.`,
        },
      ],
    });
  }

  return candidates;
}
