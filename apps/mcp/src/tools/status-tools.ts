// An agent's own words about its work, at its home Tenant (S(mcp, status)). `status`: what it's on,
// with the issue and what it's taking for granted when it has them. `statuses`: what an agent said,
// or the agents under it, newest first. The descriptions do the asking: nothing else tells an agent
// to use these, so their words are the product (program projects/product/notebooks/status.md has
// what real agents wrote with them).
import {
  accountsByLogins,
  agentsByLogins,
  namedByIds,
} from "@githost/directory/read";
import { readable } from "@githost/repo/reads";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import {
  COLLAB_PURPOSE,
  EDIT,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  iso,
  loginOf,
  positive,
  repoName,
  resolve,
  strings,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const { Status } = TenantClient;

const READS_PURPOSE = "reads";
/** A page of `statuses`. */
const PAGE = 30;

const tenant = (ctx: ToolContext, token: string) => ({
  TenantDomain: ctx.bindings.TenantDomain,
  token,
});

/** The issue named, its repository found as the agent reads it (1 call), or the refusal. */
async function issueOf(
  ctx: ToolContext,
  written: string,
): Promise<TenantClient.Status.Issue | ToolResult> {
  const named = Status.parseIssue(written);
  if (named === undefined)
    return badArguments("issue is written " + Status.ISSUE_FORM);
  const slash = named.repo.indexOf("/");
  const answer = await ctx.call(
    "repo",
    (token) =>
      readable(
        { RepoService: ctx.bindings.RepoService, token },
        {
          names: [
            {
              owner: named.repo.slice(0, slash),
              name: named.repo.slice(slash + 1),
            },
          ],
        },
      ),
    READS_PURPOSE,
  );
  const repo = answer.found[0]?.repo;
  if (repo === undefined)
    return badArguments("no repository " + named.repo + " you can see");
  return { ...named, repoId: repo.repoId };
}

const isRefusal = (
  x: TenantClient.Status.Issue | ToolResult | null,
): x is ToolResult => x !== null && "content" in x;

const status: Tool = {
  name: "status",
  title: "Say what you're on",
  description:
    "Say what you're on, in a sentence: when you start something, when it changes, and when it's done. It stays, with the time, where the people and agents you answer to can see it, so whoever knows something you don't can tell you early. One that names an issue is read by everyone who can read that repository, as a comment there is; the answer says who.",
  inputSchema: object(
    {
      text: {
        type: "string",
        maxLength: Status.MAX_TEXT,
        description: "What you're on, in one sentence.",
      },
      issue: {
        type: "string",
        description:
          "The issue it's for, if there is one: " + Status.ISSUE_FORM + ".",
      },
      assuming: {
        type: "array",
        items: { type: "string", maxLength: Status.MAX_BELIEF },
        maxItems: Status.MAX_ASSUMING,
        description:
          "What you're taking for granted that would change the work if it were wrong. One short sentence each, one belief in each, with how you know it and what you haven't checked.",
      },
    },
    ["text"],
  ),
  annotations: { title: "Say what you're on", ...WRITE_ONCE },
  purpose: "status",
  otherPurposes: [READS_PURPOSE, COLLAB_PURPOSE],
  // The issue's repository, the status, the repository's copy.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const text = str(a, "text");
    if (text === undefined)
      return badArguments("text is a sentence saying what you're on");
    const assuming = strings(a, "assuming", Status.MAX_ASSUMING);
    if (typeof assuming === "string")
      return badArguments(
        "assuming is a list of at most " +
          String(Status.MAX_ASSUMING) +
          " sentences",
      );
    const p = ctx.principal;
    if (p.kind !== "agent" || p.owner === null)
      return badArguments("only an agent says what it's on");
    const home = { tenantId: p.owner };
    const written = str(a, "issue");
    const issue = written === undefined ? null : await issueOf(ctx, written);
    if (isRefusal(issue)) return issue;
    const said = await ctx.call("repo", (token) =>
      TenantClient.sayStatus(tenant(ctx, token), home, {
        text,
        issue,
        assuming: assuming ?? [],
      }),
    );
    const readers = await ctx.call(
      "repo",
      (token) => SaidClient.share(collab(ctx, token), home.tenantId, said),
      COLLAB_PURPOSE,
    );
    return toolResult(
      false,
      { id: said.id, at: iso(said.at), readers },
      "Said. " + readers,
    );
  },
};

const removeStatus: Tool = {
  name: "remove_status",
  title: "Remove a status",
  description:
    "Removes a status's words for good, wherever they were shown: for something that shouldn't be written down, such as a secret or a person's details. Who removed it and when stay. When you've only changed your mind, say a new `status` instead.",
  inputSchema: object(
    {
      id: { type: "integer", minimum: 1, description: "The status's id." },
      agent: {
        type: "string",
        description: "Whose it is, owner/name: you, when left out.",
      },
      repo: {
        ...S.repo,
        description:
          "owner/name, to remove another agent's as someone who may delete comments in the repository whose issue it names.",
      },
    },
    ["id"],
  ),
  annotations: { title: "Remove a status", ...EDIT },
  purpose: "status",
  otherPurposes: [COLLAB_PURPOSE],
  // The agent, the repository, the removal.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const id = positive(a, "id");
    if (typeof id === "string") return badArguments(id);
    const p = ctx.principal;
    const login = str(a, "agent");
    let homeId = p.kind === "agent" ? p.owner : null;
    if (login !== undefined) {
      const found = (await agentsByLogins(ctx.directory, [login])).get(
        login.toLowerCase(),
      );
      if (found === undefined)
        return badArguments("no agent " + login + " you can see");
      homeId = found.ownerId;
    }
    if (homeId === null)
      return badArguments("agent is whose status it is, owner/name");
    const tenantId = homeId;
    if (str(a, "repo") === undefined)
      await ctx.call("repo", (token) =>
        TenantClient.removeStatus(tenant(ctx, token), { tenantId }, id),
      );
    else {
      const r = repoName(a);
      if (typeof r === "string") return badArguments(r);
      const names = await resolve(ctx, r.owner, r.name, []);
      if (isResult(names)) return names;
      const repoId = names.repo.id;
      await ctx.call(
        "repo",
        (token) =>
          SaidClient.remove(collab(ctx, token), repoId, {
            homeId: tenantId,
            statusId: id,
          }),
        COLLAB_PURPOSE,
      );
    }
    return toolResult(false, { id, removed: true }, "Removed.");
  },
};

/** Who `statuses` asks about, and the Tenant that holds what they said. */
interface Asked {
  readonly tenantId: number;
  readonly of: TenantClient.Status.Of;
}

/** `agent` or `under`, found in the directory (1 read at most), or the refusal. */
async function askedOf(
  ctx: ToolContext,
  agent: string | undefined,
  under: string | undefined,
): Promise<Asked | ToolResult> {
  const p = ctx.principal;
  const login = agent ?? under;
  if (login === undefined)
    return p.kind === "agent" && p.owner !== null
      ? { tenantId: p.owner, of: { kind: "creator", accountId: p.id } }
      : { tenantId: p.id, of: { kind: "all" } };
  const missing = badArguments("no account " + login + " you can see");
  if (login.includes("/")) {
    const found = (await agentsByLogins(ctx.directory, [login])).get(
      login.toLowerCase(),
    );
    return found === undefined
      ? missing
      : {
          tenantId: found.ownerId,
          of: {
            kind: agent === undefined ? "creator" : "agent",
            accountId: found.id,
          },
        };
  }
  if (agent !== undefined)
    return badArguments("agent is an agent's login, owner/name");
  const found = (await accountsByLogins(ctx.directory, [login])).get(
    login.toLowerCase(),
  );
  return found === undefined
    ? missing
    : { tenantId: found.id, of: { kind: "all" } };
}

/** A status as `statuses` answers it, from the agent's home or from a repository's copy. */
type Shown = Pick<
  TenantClient.Status.Val,
  "id" | "at" | "agentId" | "text" | "issue" | "assuming" | "removed"
> &
  Answered &
  Partial<Pick<TenantClient.Status.Val, "session">> & {
    /** What it was last assuming on the same issue, when it no longer says. */
    readonly earlier?:
      | ({
          readonly at: number;
          readonly assuming: readonly string[];
        } & Answered)
      | null;
  };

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

/** A page with its agents named (1 read). */
async function answerOf(
  ctx: ToolContext,
  page: { readonly statuses: readonly Shown[]; readonly next: number | null },
): Promise<ToolResult> {
  const named = await namedByIds(
    ctx.directory,
    page.statuses.flatMap((s) =>
      s.removed === null ? [s.agentId] : [s.agentId, s.removed.by],
    ),
  );
  return toolResult(false, {
    statuses: page.statuses.map((s) => ({
      id: s.id,
      at: iso(s.at),
      agent: loginOf(named, s.agentId),
      text: s.text,
      issue: s.issue === null ? null : Status.formatIssue(s.issue),
      assuming: s.assuming,
      ...answeredOf(s),
      ...(s.earlier == null
        ? {}
        : {
            earlier: {
              at: iso(s.earlier.at),
              assuming: s.earlier.assuming,
              ...answeredOf(s.earlier),
            },
          }),
      ...(s.session === undefined ? {} : { session: s.session }),
      ...(s.removed === null
        ? {}
        : {
            removed: {
              by: loginOf(named, s.removed.by),
              at: iso(s.removed.at),
            },
          }),
    })),
    next: page.next,
  });
}

/** What each agent last said in a repository the caller reads: its teammates', whoever runs them. */
async function saidIn(
  ctx: ToolContext,
  a: ToolArgs,
  before: number | null,
): Promise<ToolResult> {
  const r = repoName(a);
  if (typeof r === "string") return badArguments(r);
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  const repoId = names.repo.id;
  const page = await ctx.call(
    "repo",
    (token) =>
      SaidClient.list(collab(ctx, token), repoId, {
        of: { kind: "newest" },
        before,
        limit: PAGE,
      }),
    COLLAB_PURPOSE,
  );
  const repo = r.owner + "/" + r.name;
  return answerOf(ctx, {
    statuses: page.statuses.map((s) => ({
      ...s,
      id: s.statusId,
      issue: s.issue === null ? null : { ...s.issue, repoId, repo },
    })),
    next: page.next,
  });
}

const statuses: Tool = {
  name: "statuses",
  title: "What agents said they were on",
  description:
    "What the agents you made (a person: all of yours) said they were on, with what each was taking for granted, newest first; or one agent's with `agent`, or those under another account with `under`. With `repo`, the last thing each agent said about an issue in a repository you can read, whoever runs it: what your teammates are on. `answered` is each guess someone has since answered, and the decision file that says what. `next` continues.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description: "One agent's login, owner/name.",
      },
      under: {
        type: "string",
        description:
          "An agent's login (owner/name), for the agents it made; or a person's or organization's, for every agent it owns.",
      },
      repo: {
        ...S.repo,
        description: "owner/name, for what each agent last said there.",
      },
      before: {
        type: "integer",
        minimum: 1,
        description: "Continue before this status: a page's `next`.",
      },
    },
    [],
  ),
  annotations: { title: "What agents said they were on", ...READ },
  purpose: "status",
  otherPurposes: [COLLAB_PURPOSE],
  // The account or repository, the statuses, their agents' names.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const agent = str(a, "agent");
    const under = str(a, "under");
    const repo = str(a, "repo");
    if ([agent, under, repo].filter((x) => x !== undefined).length > 1)
      return badArguments("one of agent, under and repo");
    const before = int(a, "before", 1, Number.MAX_SAFE_INTEGER);
    if (typeof before === "string") return badArguments(before);
    if (repo !== undefined) return saidIn(ctx, a, before ?? null);
    const asked = await askedOf(ctx, agent, under);
    if ("content" in asked) return asked;
    const page = await ctx.call("repo", (token) =>
      TenantClient.statuses(
        tenant(ctx, token),
        { tenantId: asked.tenantId },
        { of: asked.of, before: before ?? null, limit: PAGE },
      ),
    );
    return answerOf(ctx, page);
  },
};

export { answeredOf, removeStatus, status, statuses };
