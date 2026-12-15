// The record tool (program design/mcp.md, "Views"): where a program's repository stands, from its own
// files, onto the repository object's GET /record with S(mcp, collab) on the caller's seal. Its
// answer is rest's record shape (@githost/rest/record), as api's GET /api/repos/:o/:r/record.
//
// Three subrequests: the directory batch that resolves `owner/name`, the Repo's summary, and one
// batch naming the authors. `project` is the same read of one project's page, without the root's
// branches (api's GET …/projects?path=), as the gateway's tool of that name.
import { namedByIds } from "@githost/directory/read";
import * as RecordClient from "@githost/repo/record-client";
import { authorIds, pageOf, recordShape } from "@githost/rest/record";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/**
 * A record page as the tools answer it, rest's recordShape: the root's (`project` ""), or a
 * project's, which `project` gives without the root's branches.
 */
async function page(
  a: ToolArgs,
  ctx: ToolContext,
  project: string,
  branches: boolean,
): Promise<ToolResult> {
  const r = repoName(a);
  if (typeof r === "string") return badArguments(r);
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  const repoId = names.repo.id;
  const summary = await ctx.call("repo", (token) =>
    RecordClient.readRecord(collab(ctx, token), repoId, project),
  );
  const named = await namedByIds(ctx.directory, authorIds(summary));
  const shaped = recordShape(
    summary,
    named,
    pageOf(ctx.links, names.repo, project),
    a.brief === true,
  );
  if (branches) return toolResult(false, shaped);
  const {
    branches: _branches,
    branches_total: _total,
    branches_truncated: _truncated,
    ...rest
  } = shaped;
  return toolResult(false, rest);
}

const record: Tool = {
  name: "record",
  title: "Record summary",
  description:
    "Where a program's repository stands, from its own files: the status document, projects (with their branches ahead/behind), recent notes, branches, activity across branches, and what's asked of the owner. Any repository: a part is null or empty where its files aren't there. Start here. `project` reads one project's page.",
  inputSchema: object(
    {
      repo: S.repo,
      project: {
        type: "string",
        description:
          "A project's path (a folder holding a STATUS.md or PLAN.md); the root without one.",
      },
      brief: {
        type: "boolean",
        description:
          "Just the top: the status line, projects and what's asked of you; no status document, notes, branches or activity.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "Record summary", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the summary, the authors' names.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const project = (str(a, "project") ?? "").replace(/^\/+|\/+$/g, "");
    return page(a, ctx, project, true);
  },
};

const project: Tool = {
  name: "project",
  title: "A project",
  description:
    "One project of a repository (a folder holding a STATUS.md or PLAN.md, at any depth; the root is always one): its status document, plan, sub-projects, activity (its own and below it, on any branch), notes, what's waiting on the owner, its open and decided decisions, and your assigned issues. `record` is the root's page.",
  inputSchema: object(
    {
      repo: S.repo,
      path: {
        type: "string",
        description:
          'The project\'s directory, e.g. "projects/web"; "" is the root.',
      },
      brief: {
        type: "boolean",
        description:
          "Just the top: the status line, projects and what's asked of you.",
      },
    },
    ["repo", "path"],
  ),
  annotations: { title: "A project", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the summary, the authors' names.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    // "" is the root's page, so the argument is read as given.
    const path = a["path"];
    if (typeof path !== "string")
      return badArguments(
        'path is required: the project\'s directory ("" for the root)',
      );
    return page(a, ctx, path.replace(/^\/+|\/+$/g, ""), false);
  },
};

/** The owner's connector's name for `record` (the gateway's program_status): the same read. */
const programStatus: Tool = {
  ...record,
  name: "program_status",
  title: "Program status",
  description:
    "Where a program's repository stands, from its own files: the status document, its projects and their branches, what's asked of you, and open and decided decisions, with a link to its page. Any repository: a part is empty where its files aren't there.",
  annotations: { title: "Program status", ...READ },
};

export { programStatus, project, record };
