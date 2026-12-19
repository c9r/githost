// A restore's id remap (design/export-restore.md, point 4): an export's rows name accounts and
// repositories by the source instance's ids, which mean someone else, or nothing, here. Each staged
// row is rewritten before it's kept, so the commit only moves rows:
// - an account id goes through the restore's people map (its login, resolved here), and to the
//   ghost (GHOST_ID, which no account has) when the target has no such login;
// - a repository id becomes the target's when it names the exported repository, and null when it
//   names another (a fork's head, a parent): the restore stands alone;
// - a team id is dropped: a team's id here is another team's there, and a wrong one could grant a
//   bypass. The accounts half of backup.ts restores team grants by slug.
// JSON that embeds ids is rewritten by its column's shape (JSON_SHAPES), never guessed: an id left
// as it was would name whoever has that id here, and in a protection rule's bypass list that grants.
import * as Said from "../said/said.ts";
import { withoutWords } from "../events/words.ts";
import type { IdKind } from "./export.ts";

/** What no account's id is: who a login the target doesn't have becomes (rendered "ghost"). */
const GHOST_ID = 0;

/** How a restore reads ids: the people map, and the exported repository's id and the target's. */
interface Remap {
  readonly account: (id: number) => number;
  readonly sourceRepo: number;
  readonly targetRepo: number;
}

/** Keys whose number is an account id, wherever they sit in a JSON value the walk rewrites. */
const ACCOUNT_KEYS = new Set([
  "accountId",
  "ownerId",
  "agentId",
  "askedBy",
  "byId",
  "holder",
  "from",
  "to",
  "assignee",
  "reviewer",
  "closedById",
  "closedByOwnerId",
  "resolvedById",
  "resolvedByOwnerId",
]);
/** Keys whose array of numbers is account ids. */
const ACCOUNT_LIST_KEYS = new Set(["bypass", "accounts", "mentions"]);
/** Keys whose number is a repository id. */
const REPO_KEYS = new Set(["sourceRepoId", "parentId", "forkId"]);
/** Keys holding team ids, dropped: a single one becomes null, a list empty. */
const TEAM_KEYS = new Set(["team", "teams", "bypassTeams"]);

/** How a JSON column holds ids. */
type Shape =
  /** An array of account ids, or null. */
  | "accounts"
  /** An object keyed by account id. */
  | "keyed"
  /** Any JSON: ids under the keys above, at any depth. */
  | "walk"
  /** An array of team ids: emptied. */
  | "teams";

/**
 * Every JSON column of an exported table that embeds ids, by its shape (export-tables.ts JSON_IDS
 * says what each holds). A test checks this names every JSON_IDS column but the text ones restore
 * rewrites itself (watches_versions.thing_id, packs.key and merged).
 */
const JSON_SHAPES: Readonly<Record<string, Readonly<Record<string, Shape>>>> = {
  acts: { chain: "accounts" },
  ci_runs: { approvers: "accounts" },
  repo_events: { payload: "walk", mentions: "accounts" },
  issue_events: { data: "walk" },
  issue_comments: { reach: "keyed" },
  issues_versions: { prior: "walk" },
  pulls: { waiting_on: "walk" },
  reviews: {
    teams: "teams",
    delegated_by: "accounts",
    reach: "keyed",
  },
  review_comments: { reach: "keyed" },
  pulls_versions: { prior: "walk" },
  merge_versions: { prior: "walk" },
  decisions_versions: { prior: "walk" },
  protection: { rule: "walk" },
  record_history: { author: "walk" },
  record_comment_ids: { reach: "keyed" },
};

function repoId(r: Remap, id: number): number | null {
  return id === r.sourceRepo ? r.targetRepo : null;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `v` with every id under a known key rewritten. */
function walk(r: Remap, v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x: unknown) => walk(r, x));
  if (!isObject(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (TEAM_KEYS.has(k)) out[k] = Array.isArray(x) ? [] : null;
    else if (typeof x === "number" && ACCOUNT_KEYS.has(k))
      out[k] = r.account(x);
    else if (typeof x === "number" && REPO_KEYS.has(k)) out[k] = repoId(r, x);
    else if (Array.isArray(x) && ACCOUNT_LIST_KEYS.has(k))
      out[k] = x.map((y: unknown) =>
        typeof y === "number" ? r.account(y) : y,
      );
    else out[k] = walk(r, x);
  }
  return out;
}

function parse(text: string): unknown {
  try {
    const v: unknown = JSON.parse(text);
    return v;
  } catch {
    return undefined;
  }
}

/** A JSON column's text rewritten by its shape; text that isn't JSON is kept as it came. */
function rewriteJson(r: Remap, shape: Shape, text: string): string {
  const v = parse(text);
  if (v === undefined || v === null) return text;
  switch (shape) {
    case "accounts":
      return JSON.stringify(
        Array.isArray(v)
          ? v.map((x: unknown) => (typeof x === "number" ? r.account(x) : x))
          : v,
      );
    case "keyed":
      return JSON.stringify(
        isObject(v)
          ? Object.fromEntries(
              Object.entries(v).map(([k, x]) => [
                /^\d+$/.test(k) ? String(r.account(Number(k))) : k,
                x,
              ]),
            )
          : v,
      );
    case "teams":
      return "[]";
    case "walk":
      return JSON.stringify(walk(r, v));
  }
}

/**
 * One staged row of `table` (its values in `columns` order) with its ids rewritten, or undefined
 * when the row doesn't come across (a team's review request). `ids` is the manifest's declaration
 * of the table's id columns.
 */
function remapRow(
  r: Remap,
  table: string,
  columns: readonly string[],
  ids: Readonly<Record<string, IdKind>>,
  row: readonly unknown[],
): unknown[] | undefined {
  const at = (c: string): number => columns.indexOf(c);
  const out = [...row];
  // A team asked to review is a team id: dropped, as every team reference is.
  if (table === "pull_reviewers" && out[at("kind")] === "team")
    return undefined;
  for (const [column, kind] of Object.entries(ids)) {
    const i = at(column);
    const v = out[i];
    if (i < 0 || typeof v !== "number") continue;
    if (kind === "account") out[i] = r.account(v);
    else if (kind === "repo")
      // An event's subject is a repository only where it says so; otherwise a number of its own.
      out[i] =
        table === "repo_events" && out[at("subject_kind")] !== "repo"
          ? v
          : repoId(r, v);
    else out[i] = null;
  }
  for (const [column, shape] of Object.entries(JSON_SHAPES[table] ?? {})) {
    const i = at(column);
    const v = out[i];
    if (i >= 0 && typeof v === "string") out[i] = rewriteJson(r, shape, v);
  }
  // A status's number is its old home's: renumbered by its row, so it's never taken for one a home
  // here said, nor for another restored one whose home became the ghost too.
  if (table === "said") {
    const seq = out[at("seq")];
    if (typeof seq === "number") out[at("status_id")] = Said.RESTORED + seq;
    // The repositories its words name are kept by the old instance's ids, and who could read this one
    // was the old one's to say: as one kept before either was, except one that's never shown.
    if (at("names") >= 0 && out[at("names")] !== "") out[at("names")] = null;
    if (at("visibility") >= 0) out[at("visibility")] = null;
    // Another repository's issue, by the old instance's id for it.
    if (at("first") >= 0) out[at("first")] = null;
  }
  // What an event sent was the source's to send, under its payer: never this repository's.
  if (table === "repo_events") {
    for (const [column, none] of [
      ["sends", null],
      ["tenant_id", 0],
      ["epoch", 0],
    ] as const)
      if (at(column) >= 0) out[at(column)] = none;
  }
  // An archive made while events still kept words doesn't bring them back.
  const said = at(
    table === "repo_events"
      ? "payload"
      : table === "issue_events"
        ? "data"
        : "",
  );
  const payload = said < 0 ? undefined : out[said];
  if (typeof payload === "string")
    out[said] = JSON.stringify(withoutWords(parse(payload)));
  // A watch's version names its watcher in its key: `watch/<account id>/<watch id>`.
  if (table === "watches_versions") {
    const i = at("thing_id");
    const v = out[i];
    const m = typeof v === "string" ? /^watch\/(\d+)\/(.*)$/.exec(v) : null;
    if (m !== null)
      out[i] = `watch/${String(r.account(Number(m[1])))}/${m[2] ?? ""}`;
  }
  return out;
}

export type { Remap, Shape };
export { GHOST_ID, JSON_SHAPES, remapRow };
