// The repositories a status's words name, in every form githost links: `owner/name#12`,
// `owner/name:issues/x.md`, `owner/name` alone, and an address of a repository or of anything in it.
// What each leads to is said-names-ops.ts's.

/** The most names one status is checked for. One that has more is shown on no repository's pages. */
const MAX_NAMES = 20;

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?";
const NAME = "[A-Za-z0-9._-]{1,100}";

/** Not inside a word, an address's path or an email; a mention (`@owner/team`) isn't a repository. */
const WORDS = new RegExp(`(?<![\\w./@&-])(${OWNER})/(${NAME})`, "g");

/** Where an address's path starts with something other than the owner. */
const PREFIX = "(?:api/v3/repos/|api/repos/|git/)?";

const escaped = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A name without what ends a sentence, git's suffix, or the one that says it's the wiki's. */
const bare = (name: string): string =>
  name.replace(/\.+$/, "").replace(/(?:\.git|\.wiki)+$/i, "");

/** Each repository `text` names once, lowercased, as `owner/name`. `origin` is this githost's. */
function reposNamedIn(text: string, origin: string): readonly string[] {
  const { host } = new URL(origin);
  // `https://host/owner/name`, `ssh://git@host/owner/name`, `git@host:owner/name`, or no scheme.
  const addresses = new RegExp(
    `(?<![\\w.-])${escaped(host)}[/:]${PREFIX}(${OWNER})/(${NAME})`,
    "gi",
  );
  const found = new Set<string>();
  for (const pattern of [addresses, WORDS])
    for (const [, owner, name] of text.matchAll(pattern)) {
      const clean = bare(name ?? "");
      if (owner !== undefined && clean !== "")
        found.add((owner + "/" + clean).toLowerCase());
    }
  return [...found];
}

export { MAX_NAMES, reposNamedIn };
