// overlaps (the gateway's; program tests/parity/authority.ts A-706): who else is changing the same
// files, from the Repo's GET /overlaps on S(mcp, collab) for the caller's seal, so the route's
// check is the tool's (contents:read). Three subrequests: the directory batch that resolves the
// repository, the overlaps, and one batch naming the agents and owners they list.
import { namedByIds } from "@githost/directory/read";
import * as OverlapsClient from "@githost/repo/overlaps-client";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  iso,
  loginOf,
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

const overlaps: Tool = {
  name: "overlaps",
  title: "Overlaps",
  description:
    "Who else is changing the same files: other open branches and pull requests that share paths with `ref`, or every one changing `path`, each measured against its own base. Ask before starting work. Newest push first, at most 50, from the 100 most recently pushed open branches (`truncated` when there may be more). A pull request's `overlaps` check compares every open branch.",
  inputSchema: object(
    {
      repo: S.repo,
      ref: { type: "string", description: "A branch or ref." },
      path: {
        type: "string",
        description: "A file's path in the repository.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "Overlaps", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the overlaps, the names.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const ref = str(a, "ref");
    const given = (str(a, "path") ?? "").replace(/^\/+|\/+$/g, "");
    const path = given === "" ? undefined : given;
    if (ref === undefined && path === undefined)
      return badArguments("give ref, path, or both");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const page = await ctx.call("repo", (token) =>
      ref !== undefined
        ? OverlapsClient.overlapsOfRef(collab(ctx, token), repoId, ref, path)
        : OverlapsClient.overlapsOnPath(collab(ctx, token), repoId, path ?? ""),
    );
    const ids = page.hits.flatMap((h) =>
      [h.agentId, h.ownerId].filter((id): id is number => id !== null),
    );
    const named = await namedByIds(ctx.directory, [...new Set(ids)]);
    return toolResult(false, {
      overlaps: page.hits.map((h) => ({
        path: h.path,
        ref: h.ref,
        pull: h.pull,
        agent: loginOf(named, h.agentId),
        owner: loginOf(named, h.ownerId),
        pushed_at: iso(h.pushedAt),
      })),
      truncated: page.more,
      ...(page.older
        ? {
            note: "Compared with the 100 most recently pushed open branches. There are older ones: a pull request's overlaps check compares every one.",
          }
        : {}),
    });
  },
};

export { overlaps };
