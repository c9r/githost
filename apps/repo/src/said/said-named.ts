// What each repository a status's words name leads to now, from the directory: the one answer both a
// repository's pages (said-names-ops.ts) and what agents see of each other (mcp's around-kit.ts) judge by.
import * as DirectoryRead from "@githost/directory/read";
import { MAX_NAMES, reposNamedIn } from "./said-names.ts";

/** The repositories a status names, by id; "hidden" for one that's never shown. */
type SaidNamed = readonly number[] | "hidden";

/** A status's words, and the repository its issue is in, as it named it, where that's known already. */
interface SaidWords {
  readonly text: string;
  readonly issueRepo: string | null;
}

const split = (
  name: string,
): { readonly owner: string; readonly name: string } => {
  const slash = name.indexOf("/");
  return { owner: name.slice(0, slash), name: name.slice(slash + 1) };
};

/**
 * What each of `said` names besides its issue's repository (1 call for all of them, none when none names
 * another). A name that leads to no repository hides the status when its owner has an account here: told
 * apart from a private one, it would say which exist. An agent's name (`owner/agent`) isn't a
 * repository's, and an owner githost doesn't have can have none here (`facebook/react`, `docs/api`). Past
 * MAX_NAMES in one, or one lookup's worth in all, it's hidden unchecked.
 */
async function repos(
  r: DirectoryRead.Reads,
  said: readonly SaidWords[],
  origin: string,
): Promise<readonly SaidNamed[]> {
  const all = new Set<string>();
  // Looked up beside them: the names as agents', and their owners.
  const owners = new Set<string>();
  const each = said.map(({ text, issueRepo }) => {
    const known = issueRepo?.toLowerCase();
    const named = reposNamedIn(text, origin).filter((n) => n !== known);
    if (named.length > MAX_NAMES) return undefined;
    const names = new Set([...all, ...named]);
    const theirs = new Set([...owners, ...named.map((n) => split(n).owner)]);
    if (names.size + theirs.size > DirectoryRead.MAX_LOOKUP) return undefined;
    for (const n of named) {
      all.add(n);
      owners.add(split(n).owner);
    }
    return named;
  });
  const names = [...all];
  if (names.length === 0)
    return each.map((named) => (named === undefined ? "hidden" : []));
  const { byName, logins } = await DirectoryRead.reposNamesIdsAndLogins(
    r,
    names.map(split),
    [],
    [...names, ...owners],
    "retired-too",
  );
  const found = new Map(names.map((n, at) => [n, byName[at]?.id] as const));
  const nowhere = (n: string): boolean =>
    found.get(n) === undefined && !logins.has(n) && logins.has(split(n).owner);
  return each.map((named) =>
    named === undefined || named.some(nowhere)
      ? "hidden"
      : [
          ...new Set(
            named.flatMap((n) => {
              const id = found.get(n);
              return id === undefined ? [] : [id];
            }),
          ),
        ],
  );
}

export type { SaidNamed as Named, SaidWords as Words };
export { repos };
