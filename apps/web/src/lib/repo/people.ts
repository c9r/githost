// A repository's People on its Tenant with the viewer's seal (Tenant.people: everyone who holds a
// role on it, each source with its role and a team by slug), a page by login, named through the
// directory, in lib/people.ts's groups. Someone outside the owning org who can't write sees direct
// grants and the owner only (`trimmed`); someone who reads only because the repository is public
// is refused the list (403) and sees the owner alone, as main showed them.
//
// Bounds, in subrequests: 2 (the Tenant's people, the directory's names), or 1 when the Tenant
// refuses the list.

import { isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { groupPeople, type PeoplePage, type Person } from "../people";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

/** People a page lists. */
export const PEOPLE_PAGE = 100;

/** A Tenant people cursor, as a paging key: `<accountId>.<login lowered>`, never a comma. */
export const peopleKey = (k: string): boolean =>
  /^\d{1,16}\.[^,\s]{1,200}$/.test(k);

/** A page of the repository's people after the Tenant's cursor `after` (null: the first). */
export async function repoPeople(
  s: Services,
  r: FoundRepo,
  after: string | null,
): Promise<PeoplePage> {
  let a: Tenant.Reach.PeopleAnswer;
  try {
    a = await s.withSeal(async (on) => {
      s.budget.spend("tenant people");
      return Tenant.people(
        { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
        { tenantId: r.view.repo.tenantId },
        { repoId: r.repoId, affiliation: "all", after, limit: PEOPLE_PAGE },
      );
    });
  } catch (e) {
    // 403: the viewer reads it only because it's public. Anything else is the error it is.
    if (!(e instanceof HttpError) || e.status !== 403) throw e;
    const own: Person = {
      login:
        r.detail.owner ?? r.detail.name.slice(0, r.detail.name.indexOf("/")),
      type: "User",
      owner: undefined,
      role: "admin",
      sources: [{ kind: "owner" }],
      refs: undefined,
    };
    return {
      groups: groupPeople(after !== null ? [] : [own]),
      shown: after !== null ? 0 : 1,
      next: undefined,
      trimmed: false,
      hidden: true,
    };
  }
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    a.people.flatMap((p) => [
      p.accountId,
      ...(p.limitedBy === null ? [] : [p.limitedBy.accountId]),
      ...p.sources.flatMap((x) => (x.maker === undefined ? [] : [x.maker])),
    ]),
  );
  const people = a.people.flatMap((p): Person[] => {
    const agent = isAgentId(p.accountId)
      ? named.agents.get(p.accountId)
      : undefined;
    const login = agent?.login ?? named.accounts.get(p.accountId)?.login;
    if (login === undefined) return [];
    // One an agent made away from here is kept a while after it retires: never shown.
    if (
      agent?.retiredAt !== undefined &&
      p.sources.every((x) => x.kind === "maker")
    )
      return [];
    return [
      {
        login,
        type: agent !== undefined ? "Bot" : "User",
        owner: agent?.owner,
        role: p.role,
        cappedBy:
          p.limitedBy === null
            ? undefined
            : (named.agents.get(p.limitedBy.accountId)?.login ??
              named.accounts.get(p.limitedBy.accountId)?.login),
        sources: p.sources.map((x) => ({
          kind: x.kind,
          role: x.role,
          ...(x.team === undefined ? {} : { team: x.team }),
          ...(x.maker === undefined
            ? {}
            : { maker: named.agents.get(x.maker)?.login }),
        })),
        refs: p.refs === null ? undefined : [...p.refs],
        paths: p.paths === null ? undefined : [...p.paths],
        ...(p.teamAbove === undefined ? {} : { teamAbove: { ...p.teamAbove } }),
      },
    ];
  });
  return {
    groups: groupPeople(people),
    shown: people.length,
    next: a.next ?? undefined,
    trimmed: a.trimmed,
    hidden: false,
  };
}
