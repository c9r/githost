// A new issue file's placement fields (conversations/routes.ts POST /conversations): `state`, one
// of the project's schema columns, and `parent`, an issue file in this repository. Each is optional
// and refused with its reason when it isn't one; given, it's written to the file's front matter
// under the schema's own keys. The board's + on a column and the table's "Add item" set them.
import { fail } from "../issues/http";
import { resolveParent } from "../repo/issue-schema";

/** Where a new issue goes, as conversationTarget answers it. */
export type Placement = {
  /** The schema's state key, its columns in order, and a new issue's column (the first). */
  readonly column: string;
  readonly states: readonly string[];
  readonly opened: string | null;
  /** The schema's parent key, and which of the asked parents the issue index holds. */
  readonly parent: string;
  readonly parents: readonly string[];
};

/**
 * A `parent` argument as the index names issues: a path from the repository's top (a leading "/"
 * allowed), `.`/`..` resolved; 422 when it can't be an issue file's path.
 */
export function parentPath(v: string): string {
  // A link (`https:…`) is no path here, whatever a leading "/" would make of it.
  const p = /^[a-z][a-z0-9+.-]*:/i.test(v.trim())
    ? undefined
    : resolveParent("", "/" + v.trim().replace(/^\/+/, ""));
  if (p === undefined || p === "")
    return fail(
      422,
      `parent must be an issue file's path in this repository (a .md file), not ${JSON.stringify(v)}`,
    );
  return p;
}

/**
 * The front matter a new issue's placement writes: its column (asked, else the schema's first),
 * and its parent, from the top, so it reads the same from any folder. 422 for a state the
 * project's schema doesn't list, or a parent the index holds no issue at.
 */
export function placementFront(
  ask: {
    readonly state?: string | undefined;
    readonly parent?: string | undefined;
  },
  at: Placement,
): Record<string, string | undefined> {
  if (ask.state !== undefined && !at.states.includes(ask.state))
    fail(
      422,
      at.states.length === 0
        ? `state can't be set: this project's schema lists no columns`
        : `state must be one of this project's columns: ${at.states.join(", ")}`,
    );
  if (ask.parent !== undefined && !at.parents.includes(ask.parent))
    fail(
      422,
      `no issue at ${ask.parent}: parent must be an issue file's path in this repository`,
    );
  return {
    [at.column]: ask.state ?? at.opened ?? undefined,
    ...(ask.parent === undefined ? {} : { [at.parent]: "/" + ask.parent }),
  };
}
