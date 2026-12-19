// What the collab tools share (issue-tools.ts, pull-tools.ts): their arguments, the one directory
// batch that resolves a repository and the logins a call names, mentions as rest's bodies link
// them, and the page URLs people read issues and pull requests on.
import {
  repoAndLogins,
  type DirectoryRepo,
  type Named,
  type WriteNames,
} from "@githost/directory/read";
import type { CollabAccess } from "@githost/repo/issues-client";
import * as RepoClient from "@githost/repo/repo-client";
import { HttpError } from "@githost/lib/http-error";
import { candidates } from "@githost/rest/bodies";
import {
  int,
  str,
  toolResult,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const COLLAB_PURPOSE = "collab";
/** The purpose the Inbox's routes take from a front. */
const INBOX_PURPOSE = "inbox";

/** GitHub's most assignees on one issue. */
const MAX_ASSIGNEES = 10;
/** The most labels one call sets. */
const MAX_LABELS = 50;
/** A page of issues: the Repo's MAX_PAGE. */
const MAX_LIST = 100;

const WRITE_ONCE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const EDIT = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const S = {
  repo: {
    type: "string",
    description: 'The repository, "owner/name".',
  },
  number: {
    type: "integer",
    minimum: 1,
    description:
      "The issue's number (a pull request's number reads its issue part).",
  },
  markdown: { type: "string", description: "The text, in Markdown." },
  comment: {
    type: "integer",
    minimum: 1,
    description: "The comment's id, from `issue`.",
  },
  logins: (what: string) => ({
    type: "array",
    items: { type: "string" },
    maxItems: MAX_ASSIGNEES,
    description: what + ": logins (an owned agent as owner/name).",
  }),
  labels: {
    type: "array",
    items: { type: "string" },
    maxItems: MAX_LABELS,
    description: "Label names (a new name makes the label).",
  },
} as const;

/** Where an answer leaves out what agents said because it couldn't be read: not that nobody said any. */
const UNREAD =
  "What agents said about this couldn't be read just now, so a guess it rests on may be missing here.";

/** `owner/name`, split; the message when it isn't one. */
function repoName(
  a: ToolArgs,
): { readonly owner: string; readonly name: string } | string {
  const full = str(a, "repo");
  const m = full === undefined ? null : /^([^/\s]+)\/([^/\s]+)$/.exec(full);
  if (m === null || m[1] === undefined || m[2] === undefined)
    return 'repo must be "owner/name"';
  return { owner: m[1], name: m[2] };
}

/** A list of strings argument, at most `max`; undefined when absent; the message when it's wrong. */
function strings(
  a: ToolArgs,
  k: string,
  max: number,
): readonly string[] | undefined | string {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > max ||
    !v.every((x): x is string => typeof x === "string" && x !== "")
  )
    return k + " must be a list of at most " + String(max) + " names";
  return v;
}

/** A required integer argument from 1; the message when it's missing or wrong. */
function positive(a: ToolArgs, k: string): number | string {
  const n = int(a, k, 1, Number.MAX_SAFE_INTEGER);
  return n === undefined ? k + " is required" : n;
}

/**
 * The account ids `logins` name, as the directory read them: an owned agent by `owner/name`, a
 * person or organization by login. The message naming the first it doesn't know.
 */
function idsOf(
  names: WriteNames,
  logins: readonly string[],
): readonly number[] | string {
  const ids: number[] = [];
  for (const login of logins) {
    const key = login.toLowerCase();
    const id = login.includes("/")
      ? names.agents.get(key)?.id
      : names.accounts.get(key)?.id;
    if (id === undefined) return "no account or agent is named " + login;
    ids.push(id);
  }
  return ids;
}

/**
 * Who a text @mentions, as ids, from the logins rest's bodies link (bodies.ts candidates). An
 * `owner/name` is that owned agent. A bare `@name` is the repository owner's agent of that name
 * when there is one, as the engine links it, else the person. A retired agent is
 * named where no one live is: its Inbox passes the mention on. Unknown names mention no one.
 */
function mentionIds(
  names: WriteNames,
  text: string | undefined,
  full: string,
): readonly number[] {
  const owner = full.slice(0, full.indexOf("/")).toLowerCase();
  const ids = new Set<number>();
  for (const login of mentionLogins(text, full)) {
    const key = login.toLowerCase();
    const id = key.includes("/")
      ? (names.agents.get(key) ?? names.retired.get(key))?.id
      : (
          names.agents.get(owner + "/" + key) ??
          names.accounts.get(key) ??
          names.retired.get(owner + "/" + key)
        )?.id;
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/**
 * What a write's answer says of the retired agents its text mentions: who they are, and that
 * someone else hears it. Not who: that's for whoever may see the agent's chain. Nothing when there
 * are none.
 */
function retiredIn(
  names: WriteNames,
  text: string | undefined,
  full: string,
): {
  readonly fields: { readonly retired?: readonly string[] };
  readonly words: string;
} {
  const ids = new Set(mentionIds(names, text, full));
  const retired = [
    ...new Set(
      [...names.retired.values()]
        .filter((g) => ids.has(g.id))
        .map((g) => g.login),
    ),
  ];
  return retired.length === 0
    ? { fields: {}, words: "" }
    : {
        fields: { retired },
        words:
          " (" +
          retired.join(", ") +
          (retired.length === 1 ? " is" : " are") +
          " retired: the nearest active agent or person above hears it)",
      };
}

/** The logins a text might mention, for the directory batch: rest's candidates. */
function mentionLogins(
  text: string | undefined,
  full: string,
): readonly string[] {
  return text === undefined ? [] : candidates(text, full).logins;
}

/** A login for each id the directory named; the id as text for one it doesn't know. */
function loginOf(named: Named, id: number | null): string | null {
  if (id === null) return null;
  return (
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login ?? String(id)
  );
}

/** A time as ISO 8601; null when unknown. 0 is unknown too: an issue file whose commit the record hasn't found yet, never 1970. */
const iso = (ms: number | null): string | null =>
  ms === null || ms === 0 ? null : new Date(ms).toISOString();

/** The page people read an issue or pull request on, under the repository's current name. */
function pageOf(
  ctx: ToolContext,
  names: Resolved,
  number: number,
  pull: boolean,
): string {
  const full = names.repo.owner + "/" + names.repo.name;
  return (
    ctx.links + "/" + full + (pull ? "/pull/" : "/issues/") + String(number)
  );
}

/** A write's names whose repository was found. */
interface Resolved extends WriteNames {
  readonly repo: DirectoryRepo;
}

/**
 * The answer about a repository the caller can't read, the same whether there is none by the name
 * or it isn't theirs to see.
 */
function noRepository(full: string): ToolResult {
  return toolResult(
    true,
    { status: 404, error: "Not Found", type: "not-found" },
    "no repository " + full + " you can see",
  );
}

/**
 * The repository a call is about, and the ids `logins` name; noRepository when there is none by the
 * name. The directory knows names, not who may read: the call's own read or write of the Repo
 * decides that. So the repository is noted in `ctx.about`, and a call that ends in an error answers
 * noRepository instead when the caller can't read it (transport-ops.ts). A tool that would answer
 * anything else without asking the Repo calls `reads` first.
 */
async function resolve(
  ctx: ToolContext,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<Resolved | ToolResult> {
  const names = await repoAndLogins(ctx.directory, owner, name, logins);
  const { repo } = names;
  const full = owner + "/" + name;
  if (repo === undefined) return noRepository(full);
  const noted = ctx.about.repo;
  if (noted !== undefined && noted.id !== repo.id)
    throw new Error("a call is about one repository: " + noted.full);
  ctx.about.repo = { id: repo.id, full };
  return { ...names, repo };
}

/**
 * Whether the caller reads repository `repoId`, as the Repo says: 1 subrequest. Any other refusal
 * is thrown.
 */
async function reads(ctx: ToolContext, repoId: number): Promise<boolean> {
  try {
    await ctx.call(
      "repo",
      (token) => RepoClient.get(collab(ctx, token), repoId),
      COLLAB_PURPOSE,
    );
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return false;
    throw error;
  }
}

const isResult = (x: Resolved | ToolResult): x is ToolResult => "content" in x;

function collab(ctx: ToolContext, token: string): CollabAccess {
  return { RepoDomain: ctx.bindings.RepoDomain, token };
}

/**
 * The program a person did it through, beside their login: `via`, their personal token's name then
 * ("mona via agent-programs", githost#112). Nothing for what they did themselves, or an agent's.
 */
function viaField(a: { readonly via?: string | undefined } | null): {
  readonly via?: string;
} {
  return a?.via === undefined ? {} : { via: a.via };
}

export type { Resolved };

export {
  viaField,
  UNREAD,
  COLLAB_PURPOSE,
  EDIT,
  INBOX_PURPOSE,
  MAX_ASSIGNEES,
  MAX_LABELS,
  MAX_LIST,
  S,
  WRITE_ONCE,
  collab,
  idsOf,
  isResult,
  iso,
  loginOf,
  mentionLogins,
  noRepository,
  reads,
  retiredIn,
  pageOf,
  positive,
  repoName,
  resolve,
  strings,
};
