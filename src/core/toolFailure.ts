import { CanonicalError, Result } from "./Result";

type ToolFailureKind =
  | "INVALID_ARGS"
  | "STALE_REF"
  | "NO_MATCH"
  | "NOT_ACTIONABLE"
  | "ACCESS_DENIED"
  | "TAB_UNAVAILABLE"
  | "BROWSER_ERROR"
  | "ACTION_UNCERTAIN"
  | "VERIFY_REQUIRED"
  | "RETRY_LIMIT"
  | "NO_PROGRESS"
  | "NO_PROGRESS_LIMIT";

export class ToolFailure extends CanonicalError {
  constructor(
    readonly kind: ToolFailureKind,
    target: string,
    nextStep: string,
  ) {
    super(`${kind}: ${target}`, nextStep);
  }
}

export function toolFailure(
  kind: ToolFailureKind,
  target: string,
  nextStep: string,
) {
  return Result.Err(new ToolFailure(kind, target, nextStep));
}
