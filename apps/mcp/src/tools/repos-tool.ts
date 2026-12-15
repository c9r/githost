// `repos` (program design/mcp.md, "Repositories"): the caller's repositories through repo's merged
// reads (`GET /reads/repos`, purpose `reads`), one call. Its description and input schema are the
// gateway's (apps/gateway/src/mcp/tools.ts); `after` carries the reads' opaque cursor, which the
// previous answer's `next_after` hands back, and a limit over the reads' page of 100 reads 100.
import { repos as readRepos } from "@githost/repo/reads";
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

export { repos };
