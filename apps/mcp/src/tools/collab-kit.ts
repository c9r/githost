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
  reach: {
    type: "object",
    description:
      'How each agent the text mentions hears it, by login: {"builder-7": "now"}. "now" interrupts it if it\'s working or wakes it if it\'s asleep; "send" waits for its next pause. Only someone who can write to the repository may choose "now" (anyone else\'s is sent); the first 5 mentioned count; a login you don\'t choose for gets the default for its state.',
    additionalProperties: { type: "string", enum: ["now", "send"] },
  },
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

/** The repository, and the ids `logins` name; a tool error when the repository isn't found. */
async function resolve(
  ctx: ToolContext,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<Resolved | ToolResult> {
  const names = await repoAndLogins(ctx.directory, owner, name, logins);
  const { repo } = names;
  if (repo === undefined)
    return toolResult(
      true,
      { status: 404, error: "Not Found" },
      "no repository " + owner + "/" + name + " you can see",
    );
  return { ...names, repo };
}

const isResult = (x: Resolved | ToolResult): x is ToolResult => "content" in x;

function collab(ctx: ToolContext, token: string): CollabAccess {
  return { RepoDomain: ctx.bindings.RepoDomain, token };
}

export type { Resolved };
/** Guesses someone answered: here, what a status says of them (status.ts and said.ts). */
interface Answered {
  readonly answered: readonly {
    readonly n: number;
    readonly at: number;
    /** Where the answer is here; null when it's in another repository, absent from the agent's home. */
    readonly path?: string | null | undefined;
  }[];
}

/**
 * The guesses someone answered, as the agent put them, with the decision file where the answer is
 * when it's in the repository the status named. An agent that says one again hasn't read it yet.
 */
const answeredOf = (s: Answered & { readonly assuming: readonly string[] }) =>
  s.answered.length === 0
    ? {}
    : {
        answered: s.answered.map((a) => ({
          assuming: s.assuming[a.n - 1],
          at: iso(a.at),
          ...(a.path === null || a.path === undefined
            ? {}
            : { decision: a.path }),
        })),
      };

/** The agent's own word on beliefs it stopped saying: at its home only (status.ts StatusSettled). */
interface Settled {
  readonly settled?:
    | readonly {
        readonly n: number;
        readonly as: string;
        readonly how: string | null;
        readonly at: number;
      }[]
    | undefined;
}

/** The beliefs the agent settled, as it put them, with what it said became of them. */
const settledOf = (s: Settled & { readonly assuming: readonly string[] }) =>
  s.settled === undefined || s.settled.length === 0
    ? {}
    : {
        settled: s.settled.map((m) => ({
          assuming: s.assuming[m.n - 1],
          as: m.as,
          ...(m.how === null ? {} : { how: m.how }),
          at: iso(m.at),
        })),
      };

export type { Answered, Settled };
export {
  answeredOf,
  settledOf,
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
  retiredIn,
  pageOf,
  positive,
  repoName,
  resolve,
  strings,
};
