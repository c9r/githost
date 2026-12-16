// What a decision file names (record-bears.ts): the repositories it links or its `about:` names, each
// with the issues of it named, and its own repository's `#n`. Pure, so `decide` says where a decision
// will show with the same reading the record makes.
import type * as Record_ from "./record.ts";

/** Repositories one decision is looked up by at most, and issues of each it's kept as naming. */
const MAX_NAMES = 20;
const MAX_ISSUES = 20;

function listOf(v: string | readonly string[] | undefined): string[] {
  if (v === undefined) return [];
  return (typeof v === "string" ? [v] : [...v])
    .map((x) => x.trim())
    .filter((x) => x !== "");
}

const keyOf = (n: { readonly owner: string; readonly name: string }): string =>
  (n.owner + "/" + n.name).toLowerCase();

/** A repository a decision names, with the issues of it it names. */
interface Named {
  readonly owner: string;
  readonly name: string;
  readonly issues: readonly number[];
}

/** What a decision names: repositories, and `#n` alone, an issue of its own repository. */
interface Names {
  readonly repos: readonly Named[];
  readonly own: readonly number[];
}

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?";
const NAME = "[A-Za-z0-9._-]{1,100}";
const NUMBER = "[1-9]\\d{0,8}";
/** A githost URL's repository, and its issue or pull request: githost.ai's, or a development instance's. */
const URL_REPO = new RegExp(
  "https?://(?:[A-Za-z0-9-]+\\.)*(?:githost\\.ai|localhost)(?::\\d+)?/(" +
    OWNER +
    ")/(" +
    NAME +
    ")(?:/(?:issues|pull|pulls)/(" +
    NUMBER +
    "))?",
  "g",
);
/** `owner/name`, alone or before `#n`: not inside a path, a URL, a word or an email. */
const PLAIN_REPO = new RegExp(
  "(?<![\\w./@:#-])(" +
    OWNER +
    ")/(" +
    NAME +
    ")(?:#(" +
    NUMBER +
    "))?(?![\\w/])",
  "g",
);
/** `#n` standing alone: this repository's issue. */
const OWN_ISSUE = new RegExp("(?<![\\w/#&@.-])#(" + NUMBER + ")\\b", "g");
/** A file's name, not a repository's: `decisions/x.md`, `src/main.ts`. */
const FILE_LIKE = /\.(?:md|mdx|ts|tsx|js|json|sql|toml|ya?ml|txt|rs|astro)$/i;

/**
 * The repositories a decision file names, `about:` first, then its links in order: once each
 * (case-insensitively), at most MAX_NAMES, each with the issues of it named; and the `#n` of its own.
 * Which of them exist is the directory's to say.
 */
function namesOf(front: Record_.Front, title: string, body: string): Names {
  const repos = new Map<
    string,
    { owner: string; name: string; issues: Set<number> }
  >();
  const add = (owner: string, written: string, n: string | undefined) => {
    // A trailing period or comma is the sentence's, not the name's.
    const name = written.replace(/[.,]+$/, "");
    if (name === "" || FILE_LIKE.test(name)) return;
    const key = keyOf({ owner, name });
    let r = repos.get(key);
    if (r === undefined) {
      if (repos.size >= MAX_NAMES) return;
      r = { owner, name, issues: new Set() };
      repos.set(key, r);
    }
    if (n !== undefined && r.issues.size < MAX_ISSUES) r.issues.add(Number(n));
  };
  for (const a of listOf(front["about"])) {
    const m =
      new RegExp(URL_REPO.source).exec(a) ??
      new RegExp("^(" + OWNER + ")/(" + NAME + ")(?:#(" + NUMBER + "))?$").exec(
        a,
      );
    if (m !== null) add(m[1] ?? "", m[2] ?? "", m[3]);
  }
  const text = [
    title,
    body,
    ...listOf(front["options"]),
    ...listOf(front["because"]),
  ].join("\n");
  for (const m of text.matchAll(URL_REPO)) add(m[1] ?? "", m[2] ?? "", m[3]);
  // A URL's path isn't a name of its own.
  const bare = text.replace(URL_REPO, " ");
  for (const m of bare.matchAll(PLAIN_REPO)) add(m[1] ?? "", m[2] ?? "", m[3]);
  const own = new Set<number>();
  for (const m of bare.matchAll(OWN_ISSUE)) {
    if (own.size >= MAX_ISSUES) break;
    own.add(Number(m[1]));
  }
  return {
    repos: [...repos.values()].map((r) => ({
      owner: r.owner,
      name: r.name,
      issues: [...r.issues],
    })),
    own: [...own],
  };
}

export type { Named, Names };
export { MAX_ISSUES, MAX_NAMES, keyOf, listOf, namesOf };
