// From the gateway (apps/gateway/src/auth/paths.ts), its byte bound and DEL and surrogate refusals included.
// Path grants (program project/platform issues/path-grants.md): the folders and files a write grant
// may change. An entry is a folder (`projects/geocoding/`, with its trailing slash: it and everything
// under it) or a file (`AGENTS.md`). No wildcards, and never the root: a grant with no `paths`
// covers every path. Paths narrow writes, never reads (git can't serve a path-limited read honestly).
// Pure: no I/O.
import { utf8Length } from "./utf8.ts";

/** Entries in one grant's `paths`, at most (the engine takes as many: pathgrant.rs ENTRIES). */
export const MAX_GRANT_PATHS = 64;
/**
 * An entry's length in UTF-8 bytes, at most: bytes, not characters, because a token carries its
 * paths in every claims seal and the seal's bound is in bytes.
 */
const MAX_PATH = 400;

/**
 * A grant's `paths` from the API: the list, normalized and without repeats, or the refusal's words.
 * `field` names it in the words ("paths", "grant.paths").
 */
export function parsePaths(v: unknown, field: string): string[] | string {
  const bad = `${field} must be a list of 1 to ${MAX_GRANT_PATHS} folders ("projects/geocoding/") or files ("AGENTS.md"), with no wildcards`;
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_GRANT_PATHS)
    return bad;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") return bad;
    const why = invalidEntry(x);
    if (why !== null) return `${field}: ${JSON.stringify(x)} ${why}`;
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

/** Why `e` isn't an entry, or null. */
function invalidEntry(e: string): string | null {
  if (e.length === 0 || utf8Length(e) > MAX_PATH)
    return `must be 1 to ${MAX_PATH} bytes of UTF-8`;
  if (e === "/" || e.startsWith("/"))
    return "is relative to the repository's root: no leading slash";
  if (/[*?[\]\\]/.test(e)) return "has a wildcard; name the folder instead";
  for (let i = 0; i < e.length; i++)
    if (e.charCodeAt(i) < 0x20 || e.charCodeAt(i) === 0x7f)
      return "has a control character";
  // Half a surrogate pair isn't text, and JSON would carry it as a six-byte escape, past what the
  // claims seal's bound allows per byte.
  if (/\p{Cs}/u.test(e)) return "has half of a surrogate pair";
  const parts = (e.endsWith("/") ? e.slice(0, -1) : e).split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".."))
    return "has an empty, . or .. segment";
  return null;
}

/** Whether the file `path` lies inside the entry `e`. */
export function inside(path: string, e: string): boolean {
  return e.endsWith("/") ? path.startsWith(e) : path === e;
}

/** Whether the entry `child` (a folder or a file) lies inside one of `parent`'s entries. */
export function entryWithin(child: string, parent: readonly string[]): boolean {
  return parent.some((p) =>
    p.endsWith("/") ? child.startsWith(p) : child === p,
  );
}

/** The first of `child`'s entries outside `parent`'s, or null when every one lies within. */
export function pathsExceed(
  child: readonly string[],
  parent: readonly string[],
): string | null {
  return child.find((c) => !entryWithin(c, parent)) ?? null;
}
