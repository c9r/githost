// What stopped an agent that nobody chose, in a person's words (auth's causes, session/ending.ts).
import * as Ending from "@githost/auth/ending";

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
