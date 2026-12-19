// What a fine-grained token or an agent's grant must hold to be shown an event, or an issue or pull
// request in a list or search: the permission its own page asks for (repo/actions.ts), so neither
// tells more than the pages it's about. As everywhere, a credential sees on a public repository what a visitor with none does.
import type * as Events from "./events.ts";
import type * as Directory from "../tenant/directory/directory.ts";
import type * as Reviews from "../tenant/reviews/reviews.ts";

/** The permissions events and entries ask for, by GitHub's names, as an answer lists them. */
const READ_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "actions",
  "checks",
  "repository_hooks",
  "administration",
] as const;
type ReadPermission = (typeof READ_PERMISSIONS)[number];

/** The areas events are named in (`<area>.<action>`): a new one doesn't compile until it's placed. */
type Area = Events.Type extends infer T
  ? T extends `${infer A}.${string}`
    ? A
    : never
  : never;

/** What reading each area's events asks for. */
const AREAS: Readonly<Record<Area, readonly ReadPermission[]>> = {
  refs: ["contents"],
  releases: ["contents"],
  record: ["contents"],
  overlap: ["contents"],
  provenance: ["contents"],
  issues: ["issues"],
  decisions: ["issues"],
  pulls: ["pull_requests"],
  merge: ["pull_requests"],
  merge_queue: ["pull_requests"],
  runs: ["actions"],
  jobs: ["actions"],
  suites: ["checks"],
  checks: ["checks"],
  statuses: ["checks"],
  webhooks: ["repository_hooks"],
  protection: ["administration"],
  // Who collaborates here: the repository's webhooks' and hooks' to hear, and left out of the feed.
  members: ["administration"],
  // Whose budget is used up: the repository's hooks' to hear, and left out of the feed.
  budget: ["administration"],
  // A repository's own events: seeing it is enough.
  repo: [],
};

/** What reading each kind of the review index's entries asks for. */
const ENTRIES: Readonly<Record<Reviews.Entry["kind"], ReadPermission>> = {
  issue: "issues",
  pull: "pull_requests",
};

const isArea = (v: string): v is Area => Object.hasOwn(AREAS, v);

/**
 * What event `kind` asks for. A comment is an issue's or a pull request's, as its payload says;
 * where it doesn't, both. A stored kind in no area asks for the most there is.
 */
function needed(
  kind: string,
  payload: Readonly<Record<string, unknown>>,
): readonly ReadPermission[] {
  if (kind.startsWith("issues.comment_"))
    return payload["isPull"] === true
      ? ["pull_requests"]
      : payload["isPull"] === false
        ? ["issues"]
        : ["issues", "pull_requests"];
  const area = kind.split(".", 1)[0] ?? "";
  return isArea(area) ? AREAS[area] : ["administration"];
}

/** What an entry of the review index asks for: an issue's page's permission, or a pull request's. */
const neededForEntry = (kind: Reviews.Entry["kind"]): ReadPermission =>
  ENTRIES[kind];

/** The permissions the reader's token or grant leaves out; none for a reader neither narrows. */
function missing(reader: Directory.Reader): ReadonlySet<ReadPermission> {
  if (reader.kind !== "account") return new Set();
  const scopes = [reader.tokenScopes, reader.grant?.scopes ?? null];
  return new Set(
    READ_PERMISSIONS.filter((p) =>
      scopes.some((s) => s !== null && s[p] === undefined),
    ),
  );
}

export type { ReadPermission };
export { missing, needed, neededForEntry };
