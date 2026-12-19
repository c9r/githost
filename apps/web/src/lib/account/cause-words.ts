// What stopped an agent that nobody chose, in a person's words (auth's causes, session/ending.ts).
import * as Ending from "@githost/auth/ending";
import type * as Tenant from "@githost/repo/tenant";

/** A stop's cause for several agents at once: "their machine isn't signed in to Claude". */
export const causeOfMany = (cause: string): string =>
  causeWords(cause)
    .replaceAll(/\bits\b/g, "their")
    .replaceAll(/\bitself\b/g, "themselves")
    .replaceAll(/\bit worked\b/g, "they worked")
    .replaceAll(/\bit\b/g, "them");

/** A stop's cause, lower case: "ran out of budget". */
export function causeWords(cause: string): string {
  if (cause === "creator-left") return "the person it worked for left";
  const key = cause === "budget-spent" ? "budget" : cause;
  const ending = Ending.endingOf({
    state: "ended",
    endedWhy: "",
    wakeRefused: null,
    waitsUntil: null,
    exhausted: false,
    by: null,
    cause: Ending.isCause(key) ? key : "ended",
  });
  return ending?.why ?? "its session ended";
}

/**
 * Why an agent stopped by its newest session moment, in causeWords' words, where nobody chose it;
 * null where it's working, waiting for its usage limit, or stopped, renewed or retired by someone.
 */
export function momentWords(
  now: Pick<Tenant.Status.AgentNow, "moment" | "why"> | null,
): string | null {
  if (now?.moment === "failed")
    return causeWords(
      now.why === "start"
        ? "start-failed"
        : now.why === "wake-refused"
          ? "wake-refused"
          : "turn-refused",
    );
  if (now?.moment === "ended" && now.why === "runner-lost")
    return causeWords("machine-lost");
  if (now?.moment === "ended" && now.why === "budget")
    return causeWords("budget");
  return null;
}
