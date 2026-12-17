// `repos` (program design/mcp.md, "Repositories"): the caller's repositories through repo's merged
// reads (`GET /reads/repos`, purpose `reads`), one call. Its description and input schema are the
// gateway's (apps/gateway/src/mcp/tools.ts); `after` carries the reads' opaque cursor, which the
// previous answer's `next_after` hands back, and a limit over the reads' page of 100 reads 100.
import { accountByLogin } from "@githost/directory/read";
import { repos as readRepos } from "@githost/repo/reads";
import { createRepo } from "@githost/repo/repo-service-client";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
} from "./tool.ts";

/** The reads' page: at most this many repositories in one answer (reads.ts ReposQuery). */
const READS_PAGE = 100;

const repos: Tool = {
  name: "repos",
  title: "Repositories",
  description:
    "The repositories you hold a role on (reader, writer or admin), with their default branch and last push. Pass full_name (owner/name) as other tools' repo.",
  inputSchema: object(
    {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "At most this many (default 100).",
      },
      after: {
        type: "string",
        description:
          "Continue after this repository name: the previous answer's `next_after`, which is null on the last page.",
      },
    },
    [],
  ),
  annotations: { title: "Repositories", ...READ },
  purpose: "reads",
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const limit = int(a, "limit", 1, 500);
    if (typeof limit === "string") return badArguments(limit);
    const answer = await ctx.call("repo", (token) =>
      readRepos(
        { RepoService: ctx.bindings.RepoService, token },
        {
          cursor: str(a, "after") ?? null,
          limit: Math.min(limit ?? 100, READS_PAGE),
        },
      ),
    );
    // `full_name` first: every other tool takes it as `repo`.
    const repositories = answer.repos.map((r) => ({
      full_name: r.ownerLogin + "/" + r.name,
      ...r,
    }));
    return toolResult(false, { repositories, next_after: answer.cursor });
  },
};

/** A repository's name, as git and the web take it (the Repo service judges it too). */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

// `create_repository` (product-head, 2026-12-16): REST's POST /user/repos and /orgs/:org/repos for
// an agent. RepoService's POST /repos (S(mcp, create) on the caller's seal) makes every check REST's
// does: a fine-grained token needs every repository and administration: write, only an
// organization's owners make its repositories, and the owner's plan bounds how many. Here only the
// owner is found: the caller's home (an agent's owner) with no read, else one directory read.
const createRepository: Tool = {
  name: "create_repository",
  title: "Create a repository",
  description:
    "Makes an empty repository, as you: under your own account (an agent's: its owner's) by default, or under an organization you own (`owner`). Private unless `visibility` is public. The same checks as the REST API: a fine-grained token needs every repository and administration: write. Answers its full_name (other tools' `repo`), its clone URL and page, and the first steps.",
  inputSchema: object(
    {
      name: { type: "string", minLength: 1, maxLength: 100 },
      owner: {
        type: "string",
        description:
          "An organization's login, to make it there; your own account when left out.",
      },
      visibility: { type: "string", enum: ["private", "public"] },
      description: { type: "string", maxLength: 350 },
    },
    ["name"],
  ),
  annotations: {
    title: "Create a repository",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: "create",
  // The owner's directory read (only when named), the create.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const name = str(a, "name");
    if (name === undefined || !NAME.test(name) || name === "." || name === "..")
      return badArguments(
        "name is required: letters, digits, '.', '-' and '_', at most 100",
      );
    const visibility = str(a, "visibility") ?? "private";
    if (visibility !== "private" && visibility !== "public")
      return badArguments("visibility is private or public");
    // An agent's login is `owner/name`: its home is its owner's account.
    const me = ctx.principal;
    const homeLogin = me.login.split("/")[0] ?? me.login;
    const asked = (str(a, "owner") ?? "").replace(/^@/, "");
    const home =
      asked === "" || asked.toLowerCase() === homeLogin.toLowerCase();
    const owner = home
      ? { id: me.owner ?? me.id, login: homeLogin }
      : await accountByLogin(ctx.directory, asked);
    if (owner === undefined) return badArguments("no account named " + asked);
    const description = str(a, "description");
    const made = await ctx.call("repo", (token) =>
      createRepo(
        { RepoService: ctx.bindings.RepoService, token },
        {
          owner: { id: owner.id },
          name,
          visibility,
          ...(description === undefined ? {} : { description }),
        },
      ),
    );
    const full = owner.login + "/" + made.name;
    const page = ctx.links + "/" + full;
    const clone = page + ".git";
    return toolResult(
      false,
      {
        full_name: full,
        visibility,
        clone_url: clone,
        page,
        first_steps: [
          "It's empty: the first push makes its default branch. Clone it with `git clone " +
            clone +
            "`, set git's user.name and user.email to the identity whoami gives, then commit and push.",
          "Or write files without a clone: commit_files with repo " +
            full +
            ".",
          "To keep its plans, status and issues as files the record reads, commit a .githost/ folder (record explains what it reads).",
        ],
      },
      "created " + full,
    );
  },
};

export { createRepository, repos };
