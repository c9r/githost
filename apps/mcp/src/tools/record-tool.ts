// The record tool (program design/mcp.md, "Views"): where a program's repository stands, from its own
// files, onto the repository object's GET /record with S(mcp, collab) on the caller's seal. Its
// answer is rest's record shape (@githost/rest/record), as api's GET /api/repos/:o/:r/record.
//
// Three subrequests: the directory batch that resolves `owner/name`, the Repo's summary, and one
// batch naming the authors.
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
} from "./tool.ts";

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
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const project = (str(a, "project") ?? "").replace(/^\/+|\/+$/g, "");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const summary = await ctx.call("repo", (token) =>
      RecordClient.readRecord(collab(ctx, token), repoId, project),
    );
    const named = await namedByIds(ctx.directory, authorIds(summary));
    const page = pageOf(ctx.links, names.repo, project);
    return toolResult(
      false,
      recordShape(summary, named, page, a.brief === true),
    );
  },
};

export { record };
