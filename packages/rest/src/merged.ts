// Home, read 6 (MECHANISMS.md "Home"; ours): what was merged or pushed in the last seven days, by what
// it was for, for everyone the signed-in person answers for (home.ts ownersOf). Each owner's Tenant
// keeps the counts as things happen (tenant/landed), in quarter hours, so a page counts from any moment,
// such as their last visit. An owner that fails, or is past the last, is named in `left_out`; if none
// answers the read fails, since "nothing" would be wrong.
import { accountsByIds } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { MAX_OWNERS, ownersOf, type LeftOut } from "./home.ts";
import { namesOf } from "./names.ts";

/**
 * Its subrequests at most: the person's organizations (1), each owner's Tenant (MAX_OWNERS), and the
 * names: of the repositories (1), and of any owner left out (1).
 */
export const BOUNDS = { homeMerged: 3 + MAX_OWNERS } as const;

const quartersShape = (quarters: Tenant.Landed.Quarters) =>
  quarters.map(([at, count]) => ({ at: iso(at), count }));

/** `GET /user/home/merged`. */
export async function homeMerged(deps: Deps) {
  const { ids, past } = await ownersOf(deps);
  const answers = await Promise.allSettled(
    ids.map((id) => Tenant.landed(deps.tenant, { tenantId: id })),
  );
  const read = answers.flatMap((r) =>
    r.status === "fulfilled" ? [r.value] : [],
  );
  const unread = ids.filter((id, i) => {
    const r = answers[i];
    if (r?.status !== "rejected") return false;
    console.error("home/merged: owner", id, r.reason);
    return true;
  });
  // A credential that reads only part is refused by each of them, in words worth passing on.
  const refused = answers.find(
    (r) =>
      r.status === "rejected" &&
      r.reason instanceof HttpError &&
      r.reason.status === 403,
  );
  if (read.length === 0 && refused?.status === "rejected") throw refused.reason;
  if (read.length === 0)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "None of the owners you answer for could be read; try again shortly",
    });
  const newest = read
    .flatMap((a) => a.outcomes)
    .sort((a, b) => b.lastAt - a.lastAt);
  const shown = newest.slice(0, Tenant.Landed.MAX_OUTCOMES);
  const leftIds = [...unread, ...past];
  const [names, owners] = await Promise.all([
    namesOf(
      deps,
      shown.map((o) => o.repoId),
      [],
    ),
    leftIds.length === 0
      ? new Map<number, { readonly login: string }>()
      : accountsByIds(deps.directory, leftIds),
  ]);
  const leftOut = (
    of: readonly number[],
    reason: LeftOut["reason"],
  ): LeftOut[] =>
    of.map((id) => ({ owner: owners.get(id)?.login ?? String(id), reason }));
  const total = new Map<number, number>();
  for (const a of read)
    for (const [at, n] of a.total) total.set(at, (total.get(at) ?? 0) + n);
  return {
    as_of: iso(Math.min(...read.map((a) => a.asOf))),
    from: iso(Math.max(...read.map((a) => a.from))),
    outcomes: shown.flatMap((o) => {
      const repo = names.repos.get(o.repoId);
      if (repo === undefined) return [];
      const full = repo.owner + "/" + repo.name;
      const url = deps.origin + "/" + full;
      return [
        {
          kind: o.kind,
          repository: { full_name: full, html_url: url },
          subject:
            o.kind === "push"
              ? null
              : {
                  number: o.number,
                  title: o.title ?? "",
                  html_url:
                    url +
                    (o.kind === "issue" ? "/issues/" : "/pull/") +
                    String(o.number),
                },
          open: o.open,
          pull:
            o.pull === null
              ? null
              : {
                  number: o.pull,
                  html_url: url + "/pull/" + String(o.pull),
                },
          latest_at: iso(o.lastAt),
          quarters: quartersShape(o.quarters),
        },
      ];
    }),
    more: newest.length > shown.length || read.some((a) => a.more),
    total: {
      quarters: quartersShape([...total].sort(([a], [b]) => a - b)),
      partial: read.some((a) => a.partial),
    },
    left_out: [...leftOut(unread, "unread"), ...leftOut(past, "past-the-last")],
  };
}
