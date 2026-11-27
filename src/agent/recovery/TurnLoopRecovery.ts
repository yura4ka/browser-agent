import { browserDebug } from "@/core/browserDebug";
import { browserTabIdSchema } from "@/core/taskCheckpoint";
import { ToolFailure } from "@/core/toolFailure";

type Phase = "stalled" | "trying-alternatives" | "exhausted";
const ALTERNATIVE_ROUNDS = 2;

type Scope =
  | { kind: "read"; keys: Set<string>; route?: bigint; tool: string }
  | { kind: "retry"; callKey: string; context: string; tool: string }
  | { kind: "scroll"; route?: bigint }
  | { kind: "open"; entry: string }
  | { kind: "verification" | "cycle" };

type Stall = {
  key: string;
  tabId?: string;
  warning: ToolFailure;
  scope: Scope;
};

export type Episode = Stall & {
  phase: Phase;
  rounds: number;
  shown: boolean;
  deferred: boolean;
};

export class TurnLoopRecovery {
  private readonly episodes = new Map<string, Episode>();

  get handoff() {
    return [...this.episodes.values()].map(
      ({ key, tabId, phase, warning }) => ({
        key,
        tabId,
        phase,
        warning:
          phase === "exhausted"
            ? new ToolFailure(
                warning.kind,
                warning.message.replace(/^\w+: /, ""),
                `Previous alternatives did not make progress. ${warning.hint} If no viable alternative remains, report the blocker now.`,
              )
            : warning,
      }),
    );
  }

  get current(): Iterable<Episode> {
    return this.episodes.values();
  }

  start(): void {
    for (const episode of this.episodes.values()) {
      episode.shown = true;
      if (episode.phase === "stalled") {
        episode.phase = "trying-alternatives";
        this.log(episode, episode.phase);
      }
    }
  }

  clear(key: string): void {
    const episode = this.episodes.get(key);
    if (!episode) return;
    this.episodes.delete(key);
    this.log(episode, "cleared");
  }

  stall(stall: Stall): ToolFailure {
    const previous = this.episodes.get(stall.key);
    if (previous) {
      if (previous.scope.kind === "read" && stall.scope.kind === "read") {
        for (const key of stall.scope.keys) previous.scope.keys.add(key);
      }
      return previous.warning;
    }
    const episode: Episode = {
      ...stall,
      phase: "stalled",
      rounds: 0,
      shown: false,
      deferred: false,
    };
    this.episodes.set(stall.key, episode);
    this.log(episode, episode.phase);
    return episode.warning;
  }

  finish(
    awaitingDelivery: (episode: Episode) => boolean,
    workingElsewhere: (episode: Episode) => boolean,
  ): ToolFailure | undefined {
    for (const episode of this.episodes.values()) {
      if (!episode.shown) continue;
      episode.shown = false;
      if (workingElsewhere(episode)) continue;
      if (!episode.deferred && awaitingDelivery(episode)) {
        episode.deferred = true;
        continue;
      }
      if (episode.phase === "exhausted") {
        return new ToolFailure(
          episode.scope.kind === "retry" ||
            episode.scope.kind === "verification"
            ? "RETRY_LIMIT"
            : "NO_PROGRESS_LIMIT",
          episode.warning.message.replace(/^\w+: /, ""),
          "Stopped after the model received the blocker and continued without progress.",
        );
      }
      if (++episode.rounds >= ALTERNATIVE_ROUNDS) {
        episode.phase = "exhausted";
        this.log(episode, episode.phase);
      }
    }
  }

  private log({ tabId, scope, rounds }: Episode, transition: string) {
    browserDebug("recovery.transition", {
      tabId: browserTabIdSchema.safeParse(tabId).data,
      scope: scope.kind,
      transition,
      rounds,
    });
  }
}
