// A status is just text (program#396): the issues, pull requests and people it names are linked as
// a comment's are, and nothing else in it is Markdown. `owner/name#12` is that repository's issue
// (its page sends a pull request's on to it), `owner/name:issues/x.md` an issue file, `#12` alone is the repository of the issue the status
// is indexed by (`home`, when the viewer reads it), and `@login` or `@owner/agent` is that account.
import { issueSlug } from "@githost/lib/record-page";
import { accountPath, issuePath, repoPath } from "./format.ts";

/** An issue file's page, as lib/record.ts issueFilePath has it (which this can't import in a unit test). */
const issueFilePath = (repo: string, path: string): string =>
  `${repoPath(repo)}/issues/${issueSlug(path).split("/").map(encodeURIComponent).join("/")}`;

/** A run of the words: plain, or linked. */
export interface StatusPart {
  readonly text: string;
  readonly href?: string;
}

/**
 * A reference or a mention, not inside a word, a path, a URL or an HTML entity: `owner/name:x.md`
 * (an issue file), `owner/name#12`, `#12`, or `@login`, as the repository's status.ts namedIn reads
 * the first one.
 */
const REF =
  /(?<![\w./#&@:-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)(?::((?:[\w.-]+\/){0,20}[\w.-]{1,200}\.md)(?![\w/-])|#([1-9]\d{0,9})(?![\w#]))|#([1-9]\d{0,9})(?![\w#])|@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]{1,100})?)(?![\w/]))/g;

/** The words in runs, each reference and mention its own run with where it goes. */
export function statusParts(
  text: string,
  home: string | null = null,
): StatusPart[] {
  const parts: StatusPart[] = [];
  let at = 0;
  for (const m of text.matchAll(REF)) {
    const [whole, repo, path, number, alone, login] = m;
    const href =
      login !== undefined
        ? accountPath(login, login.includes("/") ? "agent" : "user")
        : repo !== undefined && path !== undefined
          ? issueFilePath(repo, path)
          : repo !== undefined && number !== undefined
            ? issuePath(repo, number)
            : alone !== undefined && home !== null
              ? issuePath(home, alone)
              : undefined;
    if (href === undefined) continue;
    if (m.index > at) parts.push({ text: text.slice(at, m.index) });
    parts.push({ text: whole, href });
    at = m.index + whole.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** Whether the words name issue `number` themselves, so nothing beside them need say it again. */
export const namesIssue = (text: string, number: number): boolean =>
  new RegExp(`#${String(number)}(?!\\d)`).test(text);
