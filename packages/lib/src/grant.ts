// A grant's and a fine-grained token's one shape, and what one allows beyond another. auth bounds an
// agent's grant by its creator's or by the token that makes it; repo bounds a role a token gives by
// the agent's grant. Both ask here, so a grant fits at one exactly when it fits at the other.

/** The most an agent's grant or a fine-grained token allows. */
interface GrantLimits {
  /** Permissions by GitHub name: `{contents: "write", issues: "read"}`. */
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  /** Repository ids, or every repository its holder reaches. */
  readonly repos: readonly number[] | "all";
  /** Ref patterns narrowing writes; null: every ref. */
  readonly refs: readonly string[] | null;
  /** Folders and files narrowing writes; null: every path. */
  readonly paths: readonly string[] | null;
  /** ms since the epoch; null: it doesn't end. */
  readonly expiresAt: number | null;
}

/** The lists that narrow by entry; null in them is "every". */
const NARROWED_LISTS: readonly ("refs" | "paths")[] = ["refs", "paths"];

/** Whether `entry` lies in `held`: the same entry, or, for a path, one in a folder held ("src/"). */
const liesIn = (
  field: "refs" | "paths",
  entry: string,
  held: readonly string[],
): boolean =>
  held.includes(entry) ||
  (field === "paths" &&
    held.some((folder) => folder.endsWith("/") && entry.startsWith(folder)));

/**
 * What `next` allows beyond `current`, each as `field: value`; empty when it fits. A path fits inside a
 * folder listed. Ref patterns are compared by entry, so one inside another that isn't listed itself
 * counts as beyond it: refused where it might have fitted, never let through where it doesn't.
 */
function excessOf(current: GrantLimits, next: GrantLimits): string[] {
  const excess: string[] = [];
  for (const [name, level] of Object.entries(next.scopes)) {
    const held = current.scopes[name];
    if (held === undefined || (held === "read" && level === "write"))
      excess.push(name + ": " + level);
  }
  if (current.repos !== "all") {
    const held = new Set(current.repos);
    if (next.repos === "all") excess.push("repos: all");
    else
      for (const id of next.repos)
        if (!held.has(id)) excess.push("repos: " + String(id));
  }
  for (const field of NARROWED_LISTS) {
    const held = current[field];
    if (held === null) continue;
    const given = next[field];
    if (given === null) excess.push(field + ": every");
    else
      for (const entry of given)
        if (!liesIn(field, entry, held)) excess.push(field + ": " + entry);
  }
  if (
    current.expiresAt !== null &&
    (next.expiresAt === null || next.expiresAt > current.expiresAt)
  )
    excess.push("expiresAt: later");
  return excess;
}

/**
 * What a person's token may give an agent: its own limits and, when it manages an organization's
 * agents, `agents: "write"`, which it holds as that organization (`agentsOrg`), not as a permission.
 */
function givenBy(
  token: GrantLimits & { readonly agentsOrg: number | null },
): GrantLimits {
  return token.agentsOrg === null
    ? token
    : { ...token, scopes: { ...token.scopes, agents: "write" } };
}

export type { GrantLimits as Limits };
export { excessOf, givenBy, liesIn };
