// How a session started, in people's words (program#393, design-head's wording): the one phrasing the agent page's
// header, its Sessions list and the session page all use, so the three say it the same way.
//
//   by hand, or by its lead:  "Started by mona"
//   by an assignment:         "mona assigned it githost/program#393"  (the issue by its title where there's room)
//   by a rule (a mod's hook): "Started by staleStatus, a rule in githost/program"
//
// A lead is just whoever started it, so it needs no words of its own. The words come as parts, each a piece of text or
// a link, so an .astro page (components/sessions/StartedBy.astro) and a React island render them alike.

import {
  agentPath,
  issuePath,
  profilePath,
  pullPath,
  repoPath,
} from "./format.ts";

/** What started a session when nobody started it by hand. */
export type StartCause =
  | {
      readonly kind: "rule";
      /** The repository whose rule it was, `owner/name`. */
      readonly repo: string;
      /** The rule's name in its register.ts. */
      readonly hook: string;
    }
  | {
      readonly kind: "assignment";
      readonly repo: string;
      readonly number: number;
      /** A pull request's, not an issue's. */
      readonly pull: boolean;
      /** Its title, where the page has it; the words fall back to `repo#n`. */
      readonly title?: string | undefined;
    };

/** One piece of the words: text, or text that links. */
export type Part = {
  readonly text: string;
  readonly href?: string | undefined;
};

/** Who started it, by login (a person's, or an agent's `owner/name`), and what set it off. */
export interface Started {
  readonly startedBy: string;
  readonly cause: StartCause | null;
}

const whose = (login: string): string =>
  login.includes("/") ? agentPath(login) : profilePath(login);

/**
 * The words for how a session started, as parts. `viewer` is said as "you"; `short` names the issue by `repo#n` even
 * where its title is known, for a line with little room.
 */
export function startedParts(
  s: Started,
  opts: { viewer?: string | undefined; short?: boolean | undefined } = {},
): Part[] {
  const mine = opts.viewer !== undefined && s.startedBy === opts.viewer;
  const c = s.cause;
  if (c !== null && c.kind === "rule")
    return [
      { text: "Started by " },
      { text: c.hook },
      { text: ", a rule in " },
      { text: c.repo, href: repoPath(c.repo) },
    ];
  if (c !== null && c.kind === "assignment") {
    const ref = `${c.repo}#${c.number}`;
    const label =
      opts.short !== true && c.title !== undefined && c.title !== ""
        ? c.title
        : ref;
    const href = c.pull
      ? pullPath(c.repo, c.number)
      : issuePath(c.repo, c.number);
    const who: Part[] =
      s.startedBy === ""
        ? [{ text: "Someone" }]
        : mine
          ? [{ text: "You" }]
          : [{ text: s.startedBy, href: whose(s.startedBy) }];
    return [...who, { text: " assigned it " }, { text: label, href }];
  }
  if (s.startedBy === "") return [{ text: "Started" }];
  return [
    { text: "Started by " },
    mine ? { text: "you" } : { text: s.startedBy, href: whose(s.startedBy) },
  ];
}

/** The same words as plain text, for a title, a notification or an aria-label. */
export function startedText(
  s: Started,
  opts: { viewer?: string | undefined; short?: boolean | undefined } = {},
): string {
  return startedParts(s, opts)
    .map((p) => p.text)
    .join("");
}
