// A status is just text (program#396): the issues, pull requests and people it names are linked as
// a comment's are, and nothing else in it is Markdown. `owner/name#12` is that repository's issue or
// pull request (an issue's page sends a pull request's on to it), `owner/name:issues/x.md` an issue file,
// and `@login` or `@owner/agent` that account. `#12` alone is the repository the agent's goal is in.
// A status keeps that only as the repository of the issue it's indexed by, which is the first one its
// words name: so it's known when the first one named is itself a `#12` alone, and otherwise the `#12`
// stays words, since a link to the wrong repository is worse than none.
//
// What each one points to (its title, and whether it's open, closed or merged) is read for a whole
// page at once (lib/status-links.ts). One the viewer can't see and one that doesn't exist are both
// left as words, alike.
import { issueSlug } from "@githost/lib/record-page";
import { accountPath, issuePath, repoPath } from "./format.ts";

/** An issue file's page, as lib/record.ts issueFilePath has it (which this can't import in a unit test). */
const issueFilePath = (repo: string, path: string): string =>
  `${repoPath(repo)}/issues/${issueSlug(path).split("/").map(encodeURIComponent).join("/")}`;

/** An issue, a pull request or an issue file, by the repository's `owner/name`. */
export type StatusRef = { readonly repo: string } & (
  | { readonly number: number }
  | { readonly path: string }
);

/** A status: its words, and the issue it's indexed by, where the viewer reads its repository. */
export interface SaidStatus {
  readonly text: string;
  readonly issue: StatusRef | null;
}

/** What a reference points to now. */
export interface RefNow {
  /** The repository's `owner/name` now. */
  readonly repo: string;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
}

/**
 * What a page's references point to, by refKey: null where there's nothing the viewer can see, and
 * absent where it wasn't looked up, which links by name alone.
 */
export type RefsNow = ReadonlyMap<string, RefNow | null>;

/** A run of the words: plain, or linked. */
export interface StatusPart {
  readonly text: string;
  readonly href?: string;
}

/** An issue or pull request a status points to, for the rows beside or under its words. */
export interface StatusLink {
  readonly href: string;
  /** The repository's `owner/name`. */
  readonly repo: string;
  /** `#12`, or an issue file's name after a space. */
  readonly short: string;
  /** Null where it wasn't looked up. */
  readonly now: RefNow | null;
}

/** Where an agent the words mention leads; undefined leaves its name as words. */
export type AgentHref = (login: string) => string | undefined;

export const refKey = (r: StatusRef): string =>
  `${r.repo.toLowerCase()}${"number" in r ? `#${String(r.number)}` : `:${r.path}`}`;

const refHref = (r: StatusRef): string =>
  "number" in r ? issuePath(r.repo, r.number) : issueFilePath(r.repo, r.path);

/**
 * A reference or a mention, not inside a word, a path, a URL or an HTML entity: `owner/name:x.md`
 * (an issue file), `owner/name#12`, `#12`, or `@login`, as the repository's status.ts namedIn reads
 * the first one.
 */
const REF =
  /(?<![\w./#&@:-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)(?::((?:[\w.-]+\/){0,20}[\w.-]{1,200}\.md)(?![\w/-])|#([1-9]\d{0,9})(?![\w#]))|#([1-9]\d{0,9})(?![\w#])|@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]{1,100})?)(?![\w/]))/g;

/** Each reference and mention in the words, in order, with where it is; `ref` null for a `#12` whose repository isn't known. */
function found(
  text: string,
  home: string | null,
): {
  readonly at: number;
  readonly whole: string;
  readonly ref: StatusRef | null;
  readonly login?: string;
}[] {
  const matches = [...text.matchAll(REF)];
  // The first one named is what the status is indexed by: only then is `home` where a `#12` alone is.
  const first = matches.find((m) => m[5] === undefined);
  const alone = first?.[4] === undefined ? null : home;
  return matches.map((m) => {
    const [whole, repo, path, number, bare, login] = m;
    const at = m.index;
    if (login !== undefined) return { at, whole, ref: null, login };
    if (repo !== undefined && path !== undefined)
      return { at, whole, ref: { repo, path } };
    if (repo !== undefined && number !== undefined)
      return { at, whole, ref: { repo, number: Number(number) } };
    return {
      at,
      whole,
      ref:
        bare === undefined || alone === null
          ? null
          : { repo: alone, number: Number(bare) },
    };
  });
}

/** What a status points to: each one its words name, once, then the issue it's indexed by when they don't. */
export function statusRefs({ text, issue }: SaidStatus): StatusRef[] {
  const refs = new Map<string, StatusRef>();
  for (const { ref } of found(text, issue?.repo ?? null))
    if (ref !== null && !refs.has(refKey(ref))) refs.set(refKey(ref), ref);
  if (issue !== null && !refs.has(refKey(issue)))
    refs.set(refKey(issue), issue);
  return [...refs.values()];
}

/** The agents the words mention (`@owner/name`), each once, as written. */
export function agentsNamed(text: string): string[] {
  const named = new Map<string, string>();
  for (const { login } of found(text, null))
    if (login?.includes("/") === true && !named.has(login.toLowerCase()))
      named.set(login.toLowerCase(), login);
  return [...named.values()];
}

/** The words in runs, each reference and mention its own run with where it goes. */
export function statusParts(
  text: string,
  home: string | null = null,
  now: RefsNow = new Map(),
  agentHref: AgentHref = (login) => accountPath(login, "agent"),
): StatusPart[] {
  const parts: StatusPart[] = [];
  let at = 0;
  for (const f of found(text, home)) {
    const to = f.ref === null ? undefined : now.get(refKey(f.ref));
    const href =
      f.login !== undefined
        ? f.login.includes("/")
          ? agentHref(f.login)
          : accountPath(f.login, "user")
        : f.ref === null || to === null
          ? undefined
          : refHref({ ...f.ref, repo: to?.repo ?? f.ref.repo });
    if (href === undefined) continue;
    if (f.at > at) parts.push({ text: text.slice(at, f.at) });
    parts.push({ text: f.whole, href });
    at = f.at + f.whole.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/**
 * A linked reference as a page that belongs to the repository `within` shows it: `#12` for its own
 * `owner/name#12`, as GitHub does; every other in full.
 */
export function shortRef(text: string, within: string | undefined): string {
  return within !== undefined &&
    text.toLowerCase().startsWith(`${within.toLowerCase()}#`)
    ? text.slice(within.length)
    : text;
}

/**
 * The rows beside or under a status's words: each issue and pull request it points to with its title and state.
 * One that wasn't looked up is a link in the words already, so it's listed only when they don't name it.
 */
export function statusLinks(said: SaidStatus, now: RefsNow): StatusLink[] {
  const inWords = new Set(
    found(said.text, said.issue?.repo ?? null).flatMap(({ ref }) =>
      ref === null ? [] : [refKey(ref)],
    ),
  );
  return statusRefs(said).flatMap((ref): StatusLink[] => {
    const to = now.get(refKey(ref));
    if (to === null || (to === undefined && inWords.has(refKey(ref))))
      return [];
    const here = { ...ref, repo: to?.repo ?? ref.repo };
    return [
      {
        href: refHref(here),
        repo: here.repo,
        short:
          "number" in here
            ? `#${String(here.number)}`
            : ` ${here.path.slice(here.path.lastIndexOf("/") + 1)}`,
        now: to ?? null,
      },
    ];
  });
}

/** The runs of `parts` between characters `from` and `to` of the words, a linked run never cut: it goes with where it starts. */
export function partsBetween(
  parts: readonly StatusPart[],
  from: number,
  to: number,
): StatusPart[] {
  const out: StatusPart[] = [];
  let at = 0;
  for (const p of parts) {
    const end = at + p.text.length;
    if (p.href !== undefined) {
      if (at >= from && at < to) out.push(p);
    } else if (end > from && at < to)
      out.push({ text: p.text.slice(Math.max(0, from - at), to - at) });
    at = end;
  }
  return out;
}
