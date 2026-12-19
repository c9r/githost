// An agent's own words about its work, at its home Tenant (S(mcp, status)). `status`: what it's on,
// in a sentence, indexed by the first issue it names. `statuses`: what an agent said,
// or the agents under it, newest first. The descriptions do the asking: nothing else tells an agent
// to use these, so their words are the product (program projects/product/notebooks/status.md has
// what real agents wrote with them).
import {
  accountsByLogins,
  agentsByLogins,
  namedByIds,
  reposByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { readable } from "@githost/repo/reads";
import {
  AROUND_NAMES,
  agentNowView,
  isMadeByPerson,
  sessionNowView,
  withoutHidden,
} from "./around-kit.ts";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import * as SessionClient from "@githost/auth/session-client";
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
/** The Account's GET /session, for the goal's repository. */
const SESSION_PURPOSE = "session";
/** A page of `statuses`. */
const PAGE = 30;

const tenant = (ctx: ToolContext, token: string) => ({
  TenantDomain: ctx.bindings.TenantDomain,
  token,
});

/**
 * The repository a `#12` alone is in: the agent's goal's, from its session (1 call). Undefined for
 * no live session with a goal in a repository, or one that can't be read now: the status stands
 * without an issue.
 */
async function goalRepo(ctx: ToolContext): Promise<string | undefined> {
  try {
    const s = await ctx.call(
      "auth",
      (token) =>
        SessionClient.getSession(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
        ),
      SESSION_PURPOSE,
    );
    return s.endedAt === null && s.goal !== null && "repo" in s.goal
      ? s.goal.repo
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first issue, pull request or issue file the words name, its repository found as the agent reads it (at
 * most 2 calls), or null: none named, or none it can see. Never a refusal, since the words are the
 * status whatever they name.
 */
async function issueIn(
  ctx: ToolContext,
  text: string,
): Promise<TenantClient.Status.Issue | null> {
  const named = Status.namedIn(text);
  if (named === undefined) return null;
  const name = named.repo ?? (await goalRepo(ctx));
  if (name === undefined) return null;
  const slash = name.indexOf("/");
  const answer = await ctx.call(
    "repo",
    (token) =>
      readable(
        { RepoService: ctx.bindings.RepoService, token },
        {
          names: [{ owner: name.slice(0, slash), name: name.slice(slash + 1) }],
        },
      ),
    READS_PURPOSE,
  );
  const repo = answer.found[0]?.repo;
  if (repo === undefined) return null;
  return "path" in named
    ? { repo: name, path: named.path, repoId: repo.repoId }
    : { repo: name, number: named.number, repoId: repo.repoId };
}

const status: Tool = {
  name: "status",
  title: "Say what you're on",
  description:
    "Say what you're doing right now, the way you'd post a status. Make the first sentence one anybody could follow: what you're doing, and what it will do for people. Details for whoever you work with come after it. Name the issues and pull requests you're on as you would in a comment (#38, owner/repo#38). One about a public repository may be read by anyone at all, so leave out what isn't public. If it rests on something you haven't checked, say so, so whoever knows better can put it right.",
  inputSchema: object(
    {
      text: {
        type: "string",
        maxLength: Status.MAX_TEXT,
        description: "What you're doing right now, in a sentence or two.",
      },
    },
    ["text"],
  ),
  older: Status.OLDER_FIELDS,
  annotations: { title: "Say what you're on", ...WRITE_ONCE },
  purpose: "status",
  otherPurposes: [SESSION_PURPOSE, READS_PURPOSE, COLLAB_PURPOSE],
  // The goal's repository (for a #12 alone), the issue's repository, the status, the repository's copy.
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const given = str(a, "text");
    if (given === undefined)
      return badArguments("text says what you're on, in a sentence");
    // A session that began before a status was just text may still send its other fields.
    const text = Status.wordsOf(given, a);
    const p = ctx.principal;
    if (p.kind !== "agent" || p.owner === null)
      return badArguments("only an agent says what it's on");
    const home = { tenantId: p.owner };
    const issue = await issueIn(ctx, text);
    const said = await ctx.call("repo", (token) =>
      TenantClient.sayStatus(tenant(ctx, token), home, { text, issue }),
    );
    const readers = await ctx.call(
      "repo",
      (token) =>
        SaidClient.share(
          collab(ctx, token),
          home.tenantId,
          said,
          isMadeByPerson(ctx) ? "person" : "agent",
        ),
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
  /** "beside": the agents the caller's own maker made. */
  readonly of: TenantClient.Status.Of | "beside";
}

/** `agent` or `under`, found in the directory (1 read at most), or the refusal. */
async function askedOf(
  ctx: ToolContext,
  agent: string | undefined,
  under: string | undefined,
): Promise<Asked | ToolResult> {
  const p = ctx.principal;
  const login = agent ?? under;
  // Who made the caller: what its other agents said, it may read too.
  const maker =
    agent === undefined && p.kind === "agent" ? p.chain[0] : undefined;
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
      : found.id === maker
        ? { tenantId: found.ownerId, of: "beside" }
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
  if (found === undefined) return missing;
  return found.id === maker && p.owner !== null
    ? { tenantId: p.owner, of: "beside" }
    : { tenantId: found.id, of: { kind: "all" } };
}

/** A status as `statuses` answers it, from the agent's home or from a repository's copy. */
type Shown = Pick<
  TenantClient.Status.Val,
  "id" | "at" | "agentId" | "text" | "issue" | "removed"
> &
  Partial<Pick<TenantClient.Status.Val, "session" | "sessionNow" | "agentNow">>;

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
      ...(s.session === undefined ? {} : { session: s.session }),
      // Read at the agent's home; a repository's copy doesn't know it.
      ...(s.sessionNow === undefined
        ? {}
        : { session_now: sessionNowView(s.sessionNow) }),
      ...(s.agentNow === undefined || s.session === undefined
        ? {}
        : agentNowView({ session: s.session, agentNow: s.agentNow })),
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
    "What the agents you made (a person: all of yours) said they were on, newest first; or one agent's with `agent`, or those under another account with `under`: the account that made you, for the agents beside you. With `repo`, the last thing each agent said about an issue in a repository you can read, whoever runs it: what your teammates are on. `next` continues.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description: "One agent's login, owner/name.",
      },
      under: {
        type: "string",
        description:
          "An agent's login (owner/name), for the agents it made; or a person's or organization's, for every agent it owns. If it made you, the agents it made, without statuses about repositories you can't read.",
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
  otherPurposes: [COLLAB_PURPOSE, READS_PURPOSE],
  // The account or repository, the statuses, what their words name, which of them the caller reads,
  // their agents' names.
  bound: 4 + AROUND_NAMES,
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
    const { of } = asked;
    if (of === "beside") {
      const page = await ctx.call("repo", (token) =>
        TenantClient.statusesBeside(
          tenant(ctx, token),
          { tenantId: asked.tenantId },
          { before: before ?? null, limit: PAGE },
        ),
      );
      return answerOf(ctx, {
        statuses: await withoutHidden(ctx, page),
        next: page.next,
      });
    }
    try {
      return await answerOf(
        ctx,
        await ctx.call("repo", (token) =>
          TenantClient.statuses(
            tenant(ctx, token),
            { tenantId: asked.tenantId },
            { of, before: before ?? null, limit: PAGE },
          ),
        ),
      );
    } catch (error) {
      if (
        agent === undefined ||
        ctx.principal.kind !== "agent" ||
        !(error instanceof HttpError && error.status === 404)
      )
        throw error;
      return badArguments(
        "you can't list what " +
          agent +
          " said. If it's beside you (`whoami`), `under` with whoever made you shows what those agents said; `repo` shows what's said in a repository",
      );
    }
  },
};

/** A push's tip, as git shortens it. */
const SHORT = 7;

/**
 * For githost's plugin: what the agent last said it was on, and what it has done since, so the
 * plugin can ask whether that's still so once there's something new (plugins/githost). The agent's
 * own acts only, named by repository; a repository gone since is left out.
 */
const statusSince: Tool = {
  name: "status_since",
  title: "Your status, and what you did since",
  description:
    "For githost's plugin: whether you're an agent (`agent`; a person says nothing), the newest thing you said you were on (`status`, or null), and what you've done since, newest first: pushes, issues, pull requests, reviews and comments (`since`, at most 20; `more` when there are others).",
  inputSchema: object({}, []),
  annotations: { title: "Your status, and what you did since", ...READ },
  purpose: "status",
  // The home's answer, and the repositories' names in one directory batch.
  bound: 2,
  write: false,
  async handler(_a, ctx) {
    const p = ctx.principal;
    const tenantId = p.kind === "agent" ? p.owner : null;
    // A person says what they're on nowhere: nothing to ask.
    if (tenantId === null)
      return toolResult(false, {
        agent: false,
        status: null,
        since: [],
        more: false,
      });
    const s = await ctx.call(
      "repo",
      (token) => TenantClient.statusSince(tenant(ctx, token), { tenantId }),
      "status",
    );
    const repos = await reposByIds(
      ctx.directory,
      s.acted.map((e) => e.repoId),
    );
    const since = s.acted.flatMap((e) => {
      const r = repos.get(e.repoId);
      if (r === undefined) return [];
      const about = e.subject?.kind;
      const id = e.subject?.id;
      // Only an issue's or a pull request's number is one: the plugin names it "issue #n".
      const numbered = about === "issue" || about === "pull";
      const n =
        numbered && id !== undefined && /^[1-9]\d*$/.test(id)
          ? Number(id)
          : null;
      return [
        {
          at: iso(e.at),
          repo: r.owner + "/" + r.name,
          kind: e.kind,
          ...(about === "ref" ? { ref: id } : {}),
          ...(n === null ? {} : { number: n }),
          ...(n !== null && about === "pull" ? { pull: true } : {}),
          ...(e.title === null ? {} : { title: e.title }),
          ...(e.head === null ? {} : { head: e.head.slice(0, SHORT) }),
        },
      ];
    });
    const own = s.own;
    return toolResult(false, {
      agent: true,
      status:
        own === null
          ? null
          : {
              id: own.id,
              text: own.text,
              at: iso(own.at),
            },
      since,
      more: s.more,
    });
  },
};

export { removeStatus, status, statusSince, statuses };
