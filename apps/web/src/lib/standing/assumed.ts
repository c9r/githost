// What a pull request rests on, from what its author said. Nothing ties a status to a pull request, so
// this takes only what can be told apart without guessing: what the agent last said before it opened
// the pull request, and whatever it said, before or since, about the same issue or the pull request
// itself. Anything else it said since may be about other work, and is left out.

import type { NamedIssue, Status } from "./standing.ts";

/** One belief, and when it was said. */
export interface Assumed {
  readonly text: string;
  readonly at: number;
}

const sameIssue = (a: NamedIssue, b: NamedIssue): boolean =>
  a.repoId === b.repoId &&
  ("path" in a
    ? "path" in b && a.path === b.path
    : "number" in b && a.number === b.number);

/** The beliefs a pull request's author left, newest first, each once. `said`: its statuses, newest first. */
export function assumedFor(
  said: readonly Status[],
  pull: {
    readonly repoId: number;
    readonly number: number;
    readonly openedAt: number;
    /** When it merged: what its author said after that isn't what it was merged on. */
    readonly mergedAt?: number | null;
  },
): Assumed[] {
  const opening = said.find((s) => s.at <= pull.openedAt);
  const about = opening?.issue ?? null;
  const own: NamedIssue = {
    repoId: pull.repoId,
    repo: "",
    number: pull.number,
  };
  const texts = new Set<string>();
  return said
    .filter(
      (s) =>
        s === opening ||
        (s.at <= (pull.mergedAt ?? Infinity) &&
          s.issue !== null &&
          (sameIssue(s.issue, own) ||
            (about !== null && sameIssue(s.issue, about)))),
    )
    .flatMap((s) => s.assuming.map((text) => ({ text, at: s.at })))
    .filter((a) => {
      if (texts.has(a.text)) return false;
      texts.add(a.text);
      return true;
    });
}
