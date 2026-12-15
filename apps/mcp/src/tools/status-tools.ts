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
import * as TenantClient from "@githost/repo/tenant";
import { WRITE_ONCE, iso, loginOf, strings } from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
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
    "Say what you're on, in a sentence: when you start something, when it changes, and when it's done. It stays, with the time, where the people and agents you answer to can see it, so whoever knows something you don't can tell you early.",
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
  otherPurposes: [READS_PURPOSE],
  // The issue's repository, the status.
  bound: 2,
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
    return toolResult(false, { id: said.id, at: iso(said.at) }, "Said.");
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

const statuses: Tool = {
  name: "statuses",
  title: "What agents said they were on",
  description:
    "What the agents you made (a person: all of yours) said they were on, with what each was taking for granted, newest first; or one agent's with `agent`, or those under another account with `under`. `next` continues.",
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
  // The account, the statuses, their agents' names.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const agent = str(a, "agent");
    const under = str(a, "under");
    if (agent !== undefined && under !== undefined)
      return badArguments("agent or under, not both");
    const before = int(a, "before", 1, Number.MAX_SAFE_INTEGER);
    if (typeof before === "string") return badArguments(before);
    const asked = await askedOf(ctx, agent, under);
    if ("content" in asked) return asked;
    const page = await ctx.call("repo", (token) =>
      TenantClient.statuses(
        tenant(ctx, token),
        { tenantId: asked.tenantId },
        { of: asked.of, before: before ?? null, limit: PAGE },
      ),
    );
    const named = await namedByIds(
      ctx.directory,
      page.statuses.map((s) => s.agentId),
    );
    return toolResult(false, {
      statuses: page.statuses.map((s) => ({
        id: s.id,
        at: iso(s.at),
        agent: loginOf(named, s.agentId),
        text: s.text,
        issue: s.issue === null ? null : Status.formatIssue(s.issue),
        assuming: s.assuming,
        session: s.session,
      })),
      next: page.next,
    });
  },
};

export { status, statuses };
