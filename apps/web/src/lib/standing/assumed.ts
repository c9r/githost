// What a pull request rests on, from what its author said. Nothing ties a status to a pull request, so
// this takes only what can be told apart without guessing. Where the pull request closes or links an
// issue, that's what it's for: what its author said about that issue counts, and a status about another
// one doesn't. Where it names none, the last thing said before it opened counts, and whatever was said
// about the same issue. What's said about the pull request itself always counts. Anything else may be
// about other work, and is left out.

import { answerTo, type Answered } from "./answered.ts";
import type { NamedIssue, Status } from "./standing.ts";

/** One belief, and when it was said. */
export interface Assumed {
  readonly text: string;
  readonly at: number;
  /** The status it's in, its place there (from 1), and the issue that status names. */
  readonly status: number;
  readonly n: number;
  readonly issue: NamedIssue | null;
  /** What someone said to it; null while nobody has. */
  readonly answered: Answered | null;
}

const sameIssue = (a: NamedIssue, b: NamedIssue): boolean =>
  a.repoId === b.repoId &&
  ("path" in a
    ? "path" in b && a.path === b.path
    : "number" in b && a.number === b.number);

/** An issue as a pull request's text names it: `repo` is null for its own repository. */
type Ref = { readonly repo: string | null } & (
  | { readonly path: string }
  | { readonly number: number }
);

const REPO = String.raw`[A-Za-z0-9][\w-]*\/[\w.-]+`;
/** "Closes #3", "Fixes ada/maps#3", "Closes ada/maps:issues/x.md": repo's closing keywords (issues-closing.ts). */
const CLOSES = new RegExp(
  String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:(${REPO})?#(\d{1,9})\b|(?:(${REPO}):)?([\w./-]+\.md)\b)`,
  "gi",
);
/** A link to an issue's page or its file: /ada/maps/issues/3, /ada/maps/blob/main/web/issues/x.md. */
const LINKS = new RegExp(
  String.raw`\/(${REPO})\/(?:issues\/(\d{1,9})\b|(?:issues|blob\/[^/\s)]+)\/((?:[\w.-]+\/)*issues\/[\w./-]+\.md)\b)`,
  "g",
);

/** The issues a pull request's text closes or links. */
function issuesNamed(text: string): Ref[] {
  const ref = (
    repo: string | undefined,
    number: string | undefined,
    path: string | undefined,
  ): Ref[] =>
    number !== undefined
      ? [{ repo: repo ?? null, number: Number(number) }]
      : path !== undefined
        ? [{ repo: repo ?? null, path }]
        : [];
  return [
    ...[...text.matchAll(CLOSES)].flatMap((m) => ref(m[1] ?? m[3], m[2], m[4])),
    ...[...text.matchAll(LINKS)].flatMap((m) => ref(m[1], m[2], m[3])),
  ];
}

/** The first repository other than its own, `repo`, whose issue a pull request's text closes or links. */
export function elsewhereNamed(text: string, repo: string): string | null {
  const here = repo.toLowerCase();
  return (
    issuesNamed(text).find(
      (r) => r.repo !== null && r.repo.toLowerCase() !== here,
    )?.repo ?? null
  );
}

/** The beliefs a pull request's author left, newest first, each once. `said`: its statuses, newest first. */
export function assumedFor(
  said: readonly Status[],
  pull: {
    readonly repoId: number;
    readonly number: number;
    /** Its repository's `owner/name`. */
    readonly repo: string;
    /** Its title and body, or as much as is known of them. */
    readonly text: string;
    readonly openedAt: number;
    /** When it merged: what its author said after that isn't what it was merged on. */
    readonly mergedAt?: number | null;
  },
): Assumed[] {
  const named = issuesNamed(pull.text);
  const here = pull.repo.toLowerCase();
  const isNamed = (issue: NamedIssue): boolean =>
    named.some((r) => {
      const repo = (r.repo ?? here).toLowerCase();
      return (
        (repo === here
          ? issue.repoId === pull.repoId
          : issue.repo.toLowerCase() === repo) &&
        ("path" in r
          ? "path" in issue && issue.path === r.path
          : "number" in issue && issue.number === r.number)
      );
    });
  const last = said.find((s) => s.at <= pull.openedAt);
  const elsewhere =
    named.length > 0 && last?.issue != null && !isNamed(last.issue);
  const opening = elsewhere ? undefined : last;
  const about = opening?.issue ?? null;
  const own: NamedIssue = {
    repoId: pull.repoId,
    repo: pull.repo,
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
            isNamed(s.issue) ||
            (about !== null && sameIssue(s.issue, about)))),
    )
    .flatMap((s) =>
      s.assuming.map((text, i) => ({
        text,
        at: s.at,
        status: s.id,
        n: i + 1,
        issue: s.issue,
        answered: answerTo(s.answered, i) ?? null,
      })),
    )
    .filter((a) => {
      if (texts.has(a.text)) return false;
      texts.add(a.text);
      return true;
    });
}
