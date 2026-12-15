// A repository's People on its Tenant with the viewer's seal (Tenant.people: everyone who reaches
// it, and how), named through the directory, in lib/people.ts's groups. The Tenant lists them to
// the repository's admins, a page by account id, with how each reaches it but not which team or
// each source's role (gap repo-people); anyone else sees the owner alone, as main shows someone
// who reads only because the repository is public.
//
// Bounds, in subrequests: 2 (the Tenant's people, the directory's names), or 1 when the Tenant
// refuses the list.

import { isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { gap } from "../gaps";
import {
  groupPeople,
  type PeoplePage,
  type Person,
  type PersonSource,
} from "../people";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

/** People a page lists. */
export const PEOPLE_PAGE = 100;

/**
 * How the Tenant says someone reaches the repository, as main's row names its source. An org's
 * owner is its admin through the org, so the row says so ("admin, as an owner of acme"), not
 * "as a member".
 */
const SOURCE: Record<Tenant.Reach.Via, PersonSource> = {
  owner: { kind: "owner" },
  "org-owner": { kind: "org", role: "admin" },
  base: { kind: "org" },
  team: { kind: "team" },
  direct: { kind: "direct" },
  // An agent reaches it through its owner's role: its owner's, as the owner's own row says.
  "agent-owner": { kind: "owner" },
};

/** A page of the repository's people after account id `after` (0: the first). */
export async function repoPeople(
  s: Services,
  r: FoundRepo,
  after: number,
): Promise<PeoplePage> {
  let a: Tenant.Reach.PeopleAnswer;
  try {
    a = await s.withSeal(async (on) => {
      s.budget.spend("tenant people");
      return Tenant.people(
        { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
        { tenantId: r.view.repo.tenantId },
        { repoId: r.repoId, via: null, after, limit: PEOPLE_PAGE },
      );
    });
  } catch (e) {
    // 403: the viewer reads the repository but isn't its admin. A 404 (the Tenant doesn't hold the
    // repository, or the viewer has no rank on it) is the error it is.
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
    // Only the repository's admins read the list for now; everyone else sees its owner.
    return gap("repo-people", {
      groups: groupPeople(after !== 0 ? [] : [own]),
      shown: after !== 0 ? 0 : 1,
      next: undefined,
      trimmed: false,
      hidden: true,
    });
  }
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    a.people.map((p) => p.accountId),
  );
  const people = a.people.flatMap((p): Person[] => {
    const agent = isAgentId(p.accountId)
      ? named.agents.get(p.accountId)
      : undefined;
    const login = agent?.login ?? named.accounts.get(p.accountId)?.login;
    if (login === undefined) return [];
    // Each way it reaches the repository, once; which team, and each one's own role, wait on
    // the Tenant (gap repo-people).
    const sources = [...new Set(p.via)]
      .map((v) => SOURCE[v])
      .filter(
        (x, i, all) =>
          all.findIndex((y) => y.kind === x.kind && y.role === x.role) === i,
      );
    return [
      {
        login,
        type: agent !== undefined ? "Bot" : "User",
        owner: agent?.owner,
        role: p.role,
        sources: gap(
          "repo-people",
          sources.map((x) => ({ ...x })),
        ),
        refs: p.refs === null ? undefined : [...p.refs],
      },
    ];
  });
  return {
    groups: groupPeople(people),
    shown: people.length,
    next: a.next === null ? undefined : String(a.next),
    trimmed: false,
    hidden: false,
  };
}
