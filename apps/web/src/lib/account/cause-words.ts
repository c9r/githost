// What stopped an agent that nobody chose, in a person's words (auth's causes, session/ending.ts).
import * as Ending from "@githost/auth/ending";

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
