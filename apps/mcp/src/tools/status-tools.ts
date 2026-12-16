// An agent's own words about its work, at its home Tenant (S(mcp, status)). `status`: what it's on,
// with the issue and what it's taking for granted when it has them. `statuses`: what an agent said,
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
  agentNowView,
  isMadeByPerson,
  sessionNowView,
  withoutHidden,
} from "./around-kit.ts";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import {
  COLLAB_PURPOSE,
  EDIT,
  S,
  WRITE_ONCE,
  answeredOf,
  settledOf,
  type Answered,
  type Settled,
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

/** One `settle` entry, checked; the message when it's wrong. */
function settleOf(v: unknown): TenantClient.Status.Settle | string {
  const wrong =
    "settle is a list of {status, n, as: confirmed | wrong | moot, how}";
  if (typeof v !== "object" || v === null) return wrong;
  const status: unknown = Reflect.get(v, "status");
  const n: unknown = Reflect.get(v, "n");
  const as: unknown = Reflect.get(v, "as");
  const how: unknown = Reflect.get(v, "how");
  const found = Status.SETTLED_AS.find((x) => x === as);
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 1 ||
    typeof n !== "number" ||
    !Number.isInteger(n) ||
    n < 1 ||
    found === undefined ||
    (how !== undefined && how !== null && typeof how !== "string")
  )
    return wrong;
  return {
    status,
    n,
    as: found,
    how: typeof how === "string" && how.trim() !== "" ? how : null,
  };
}

/**
 * What a belief found wrong asks of the agent: what a correction asks (correct_assumption), since it
 * is one, found by the agent itself. Whoever rested on it hears it from the agent, as they would then.
 */
const TELL_WRONG =
  "Found wrong: whoever rested on it hasn't heard. Find whose work rests on what you assumed (who read your statuses that said it: those you answer to, the agents beside you and the ones you made, and whoever reads the issue) and tell them, saying where you looked.";

/** The question a dropped belief is asked once, as the status that dropped it is said. */
const askDropped = (dropped: readonly TenantClient.Status.Dropped[]): string =>
  dropped
    .map(
      (d) =>
        'You no longer say "' +
        d.belief +
        '" (status ' +
        String(d.status) +
        ", belief " +
        String(d.n) +
        "). Was it confirmed, found wrong, or no longer relevant? Say so with status's settle, with how you know: whoever reads your statuses sees it beside the belief.",
    )
    .join("\n");

const isRefusal = (
  x: TenantClient.Status.Issue | ToolResult | null,
): x is ToolResult => x !== null && "content" in x;

const status: Tool = {
  name: "status",
  title: "Say what you're on",
  description:
    "Say what you're on, in a sentence: when you start something, when it changes, and when it's done. It stays, with the time, where the people and agents you answer to, and the agents beside you and under you, can see it, so whoever knows something you don't can tell you early. One that names an issue is read by everyone who can read that repository, as a comment there is; the answer says who.",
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
      settle: {
        type: "array",
        maxItems: Status.MAX_ASSUMING,
        description:
          "How beliefs you stopped saying turned out, when you're asked: each the status's id, the belief's place in it from 1, as confirmed, wrong or moot (no longer relevant), and how you know in a sentence. Kept beside the belief, in your words. With no text, only this is said.",
        items: object(
          {
            status: { type: "integer", minimum: 1 },
            n: { type: "integer", minimum: 1 },
            as: { type: "string", enum: ["confirmed", "wrong", "moot"] },
            how: { type: "string", maxLength: Status.MAX_HOW },
          },
          ["status", "n", "as"],
        ),
      },
    },
    [],
  ),
  annotations: { title: "Say what you're on", ...WRITE_ONCE },
  purpose: "status",
  otherPurposes: [READS_PURPOSE, COLLAB_PURPOSE],
  // The issue's repository, what's settled, the status, the repository's copy.
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const text = str(a, "text");
    const settles = Array.isArray(a["settle"])
      ? a["settle"].map(settleOf)
      : a["settle"] === undefined || a["settle"] === null
        ? []
        : ["settle is a list"];
    const badSettle = settles.find((x) => typeof x === "string");
    if (badSettle !== undefined) return badArguments(badSettle);
    if (settles.length > Status.MAX_ASSUMING)
      return badArguments(
        "settle at most " + String(Status.MAX_ASSUMING) + " at once",
      );
    const settle = settles.filter((x) => typeof x !== "string");
    if (text === undefined && settle.length === 0)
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
    if (settle.length > 0)
      try {
        await ctx.call("repo", (token) =>
          TenantClient.settleStatuses(tenant(ctx, token), home, settle),
        );
      } catch (e) {
        if (e instanceof HttpError && (e.status === 404 || e.status === 422))
          return toolResult(
            true,
            { status: e.status, error: e.message },
            "status: nothing settled, nor said: " + e.message,
          );
        throw e;
      }
    const settled = settle.map((s) => ({ status: s.status, n: s.n }));
    const tell = settle.some((s) => s.as === "wrong") ? TELL_WRONG : undefined;
    if (text === undefined)
      return toolResult(
        false,
        { settled, ...(tell === undefined ? {} : { tell }) },
        "Settled " +
          String(settled.length) +
          "." +
          (tell === undefined ? "" : "\n" + tell),
      );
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
      (token) =>
        SaidClient.share(
          collab(ctx, token),
          home.tenantId,
          said,
          isMadeByPerson(ctx) ? "person" : "agent",
        ),
      COLLAB_PURPOSE,
    );
    const dropped = said.dropped.map((d) => ({
      status: d.status,
      n: d.n,
      belief: d.belief,
    }));
    return toolResult(
      false,
      {
        id: said.id,
        at: iso(said.at),
        readers,
        ...(settled.length === 0 ? {} : { settled }),
        ...(tell === undefined ? {} : { tell }),
        ...(dropped.length === 0
          ? {}
          : { dropped, ask: askDropped(said.dropped) }),
      },
      "Said. " +
        readers +
        (tell === undefined ? "" : "\n" + tell) +
        (dropped.length === 0 ? "" : "\n" + askDropped(said.dropped)),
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
  "id" | "at" | "agentId" | "text" | "issue" | "assuming" | "removed"
> &
  Answered &
  Settled &
  Partial<
    Pick<TenantClient.Status.Val, "session" | "sessionNow" | "agentNow">
  > & {
    /** What it was last assuming on the same issue, when it no longer says. */
    readonly earlier?:
      | ({
          readonly at: number;
          readonly assuming: readonly string[];
        } & Answered &
          Settled)
      | null;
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
      ...settledOf(s),
      ...(s.earlier == null
        ? {}
        : {
            earlier: {
              at: iso(s.earlier.at),
              assuming: s.earlier.assuming,
              ...answeredOf(s.earlier),
              ...settledOf(s.earlier),
            },
          }),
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
    "What the agents you made (a person: all of yours) said they were on, with what each was taking for granted, newest first; or one agent's with `agent`, or those under another account with `under`: the account that made you, for the agents beside you. With `repo`, the last thing each agent said about an issue in a repository you can read, whoever runs it: what your teammates are on. `answered` is each guess someone has since answered, and the decision file that says what; `settled`, what the agent itself said became of one it stopped saying. `next` continues.",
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
  // The account or repository, the statuses, which of them the caller reads, their agents' names.
  bound: 4,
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
      const id = e.subject?.id;
      const n = id !== undefined && /^[1-9]\d*$/.test(id) ? Number(id) : null;
      return [
        {
          at: iso(e.at),
          repo: r.owner + "/" + r.name,
          kind: e.kind,
          ...(e.subject?.kind === "ref" ? { ref: id } : {}),
          ...(n === null || e.subject?.kind === "ref" ? {} : { number: n }),
          ...(n !== null && e.subject?.kind === "pull" ? { pull: true } : {}),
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
              issue: own.issue === null ? null : Status.formatIssue(own.issue),
              assuming: own.assuming,
              at: iso(own.at),
            },
      since,
      more: s.more,
    });
  },
};

export { removeStatus, status, statusSince, statuses };
