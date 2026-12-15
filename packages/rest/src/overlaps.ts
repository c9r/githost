// Overlaps (docs/api/overlaps.md, githost's own; GitHub has none): who else is changing these
// files, ported from the gateway's api/v3-overlaps.ts. The Repo object's overlap index answers
// (repo/overlap); this names its agents and their owners in one directory batch and shapes each row
// as the gateway did.
import { namedByIds, repoByName, type Named } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import * as Overlap from "@githost/repo/overlap";
import * as OverlapClient from "@githost/repo/overlap-client";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";

/** Each function's subrequests at most: the repository, the overlaps, the names. */
export const BOUNDS = { listOverlaps: 3 } as const;

/** One row of `GET …/overlaps`, as docs/api/overlaps.md gives it. */
export interface OverlapRow {
  readonly path: string;
  readonly ref: string;
  readonly branch: string | null;
  readonly pull_request: {
    readonly number: number;
    readonly url: string;
    readonly html_url: string;
  } | null;
  readonly agent: {
    readonly login: string;
    readonly type: "Bot" | "User";
  } | null;
  readonly on_behalf_of: { readonly login: string } | null;
  readonly pushed_at: string | null;
}

export interface OverlapList {
  readonly rows: readonly OverlapRow[];
  /** More work shares these paths than the answer holds (`x-githost-truncated`). */
  readonly truncated: boolean;
}

const HEADS = "refs/heads/";

const loginOf = (named: Named, id: number): string =>
  named.accounts.get(id)?.login ?? named.agents.get(id)?.login ?? String(id);

/**
 * `GET /api/v3/repos/:owner/:repo/overlaps?ref=&path=&per_page=`: other work sharing paths with
 * `ref`, or every active branch changing `path`, or both (that path, other than that ref). Newest
 * push first, at most `perPage` (default and most 50). 422 without either. The Repo checks the
 * caller reads the repository (contents:read). 3 calls.
 */
export async function listOverlaps(
  deps: Deps,
  owner: string,
  name: string,
  q: {
    readonly ref: string | undefined;
    readonly path: string | undefined;
    readonly perPage: number;
  },
): Promise<OverlapList> {
  if (q.ref === undefined && q.path === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "ref or path is required",
    });
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page =
    q.ref !== undefined
      ? await OverlapClient.overlapsOfRef(deps.collab, repo.id, q.ref, q.path)
      : await OverlapClient.overlapsOnPath(deps.collab, repo.id, q.path ?? "");
  const limit = Math.min(Math.max(1, Math.floor(q.perPage)), Overlap.API_ROWS);
  const hits = page.hits.slice(0, limit);
  const ids = hits.flatMap((h) =>
    [h.agentId, h.ownerId].filter((id): id is number => id !== null),
  );
  const named = await namedByIds(deps.directory, [...new Set(ids)]);
  const api =
    deps.origin +
    "/api/v3/repos/" +
    encodeURIComponent(repo.owner) +
    "/" +
    encodeURIComponent(repo.name);
  const html = deps.origin + "/" + repo.owner + "/" + repo.name;
  return {
    rows: hits.map((h) => ({
      path: h.path,
      ref: h.ref,
      branch: h.ref.startsWith(HEADS) ? h.ref.slice(HEADS.length) : null,
      pull_request:
        h.pull === null
          ? null
          : {
              number: h.pull,
              url: api + "/pulls/" + h.pull,
              html_url: html + "/pull/" + h.pull,
            },
      agent:
        h.agentId === null
          ? null
          : {
              login: loginOf(named, h.agentId),
              type: h.ownerId === null ? "User" : "Bot",
            },
      on_behalf_of:
        h.ownerId === null ? null : { login: loginOf(named, h.ownerId) },
      pushed_at: iso(h.pushedAt),
    })),
    truncated: page.more || page.hits.length > limit,
  };
}
