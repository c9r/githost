// Collaborators (docs/api/repositories.md "Collaborators"): `PUT /repos/:owner/:repo/collaborators/
// :username`. The owner's Tenant holds the repository's grants and invitations, and decides who
// may give them; rest resolves the names. As GitHub's: a person is invited (201 with the
// invitation) and becomes a collaborator on accepting; an owned agent is granted at once (204),
// since agents accept nothing.

import { isAgentId, repoByName } from "@githost/directory/read";
import { invitationShape } from "@githost/github-shapes/invitations";
import { permissionsOf } from "@githost/github-shapes/permissions";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import {
  createInvitation,
  deleteAccess,
  people as tenantPeople,
  putAccess,
  type Reach,
} from "@githost/repo/tenant";
import { parsePaths } from "@githost/repo/paths";
import { normalizePattern, validPattern } from "@githost/repo/patterns";
import { invalid, oneOf, onlyFields, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, signedIn, writeNames } from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  putCollaborator: 4,
  deleteCollaborator: 2,
  listCollaborators: 3,
} as const;

export type { Body } from "./body.ts";

/** GitHub's repository invitation, and ours: the limits its grant will have. */
export type InvitedCollaborator = ReturnType<typeof invitationShape> & {
  readonly ref_patterns: readonly string[] | null;
  readonly paths: readonly string[] | null;
};

/** GitHub's `permission` names, as the Tenant's roles. */
const ROLES = {
  pull: "read",
  read: "read",
  triage: "triage",
  push: "write",
  write: "write",
  maintain: "maintain",
  admin: "admin",
} as const satisfies Record<string, Reach.Role>;

const PERMISSIONS = Object.keys(ROLES) as (keyof typeof ROLES)[];

/** What a PUT takes; anything else is refused, so no limit is dropped without a word. */
const PUT_FIELDS = ["permission", "refs", "ref_patterns", "paths"] as const;

/**
 * `refs`, as a token's and an agent's grant name it, or `ref_patterns`, as this list answers it: a
 * non-empty list of ref patterns, normalized; null for every ref; undefined, left out, to keep the
 * limit there is.
 */
function refPatternsOf(b: Body): readonly string[] | null | undefined {
  if (b.refs !== undefined && b.ref_patterns !== undefined)
    throw invalid("refs and ref_patterns are the same limit: send one");
  const field = b.refs !== undefined ? "refs" : "ref_patterns";
  const v = b[field];
  if (v === undefined || v === null) return v;
  if (Array.isArray(v) && v.length > 0 && v.every(validPattern))
    return v.map(normalizePattern);
  throw invalid(field + " must be a non-empty list of ref patterns, or null");
}

/** `paths`: the folders and files writes are limited to; null for every path; undefined to keep them. */
function pathsOf(b: Body): readonly string[] | null | undefined {
  const v = b.paths;
  if (v === undefined || v === null) return v;
  const paths = parsePaths(v, "paths");
  if (typeof paths === "string") throw invalid(paths);
  return paths;
}

/**
 * `PUT /repos/:owner/:repo/collaborators/:username {permission?, refs?, paths?}` (push by
 * default; ours: `refs`, or `ref_patterns`, and `paths`, the refs and the folders and files their writes are
 * limited to, which an invitation carries until it's accepted; one left out stays as it is, so a
 * GitHub client changing `permission` alone lifts no limit, and null lifts it): `granted` when the
 * grant is changed at once (an agent, an org member, or a person who already holds one, a demotion
 * included), with the limits in force; for a person new to the repository, an invitation, answered as GitHub's repository
 * invitation. Calls: the repository and the login in one directory batch (1), the Tenant's grant
 * (1), and for an invitation the Tenant's invitation (1) and the inviter's name (1).
 */
export async function putCollaborator(
  deps: Deps,
  owner: string,
  name: string,
  username: string,
  b: Body,
): Promise<
  | { readonly granted: Reach.GrantPut }
  | { readonly invited: InvitedCollaborator }
> {
  const viewer = signedIn(deps);
  onlyFields(b, PUT_FIELDS);
  const role = ROLES[oneOf(b, "permission", PERMISSIONS) ?? "push"];
  const refs = refPatternsOf(b);
  const paths = pathsOf(b);
  const found = await writeNames(deps, owner, name, [username]);
  const d = found.repo;
  // A repository's Tenant is its owner's; an agent's own repositories aren't reached this way yet.
  if (isAgentId(d.ownerId)) {
    // Read to the caller first (1 call, on this path alone): a stranger gets the 404 a missing
    // repository gets, not a 422 that says a private one exists.
    await deps.repo.get({ repoId: d.id });
    throw invalid("an agent's repositories take no collaborators yet");
  }
  // A collaborator is a person or an agent: an organization is no one to invite, and an invitation
  // to one would sit unaccepted in the Tenant's budget until it expired. 404, as main answered,
  // once the repository is read to the caller, so a stranger learns no more than a missing one.
  if (found.orgs.has(username.toLowerCase())) {
    await deps.repo.get({ repoId: d.id });
    throw notFound();
  }
  const tenant = { tenantId: d.ownerId };
  const inviteeId = found.ids.get(username.toLowerCase()) ?? 0;
  // A grant changed at once: an agent's, an org member's, or a person's who holds one already, so
  // a demotion takes effect now (as main applied it), not when an invitation is accepted. Only a
  // person new to the repository is invited: the Tenant answers that 422 `invite-them`.
  try {
    const granted = await putAccess(deps.tenant, tenant, d.id, inviteeId, {
      role,
      refs,
      paths,
    });
    return { granted };
  } catch (error) {
    if (!(error instanceof HttpError) || error.type !== "invite-them")
      throw error;
  }
  const invitation = await createInvitation(deps.tenant, tenant, {
    kind: "repo",
    repoId: d.id,
    inviteeId,
    role,
    refs,
    paths,
  });
  const names = await namesOf(deps, [], [viewer.accountId, inviteeId]);
  const person = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const shape = invitationShape(
    {
      origin: deps.origin,
      repo: { repoId: d.id, name: d.name },
      owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
      cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
      invitee: person(inviteeId),
      inviter: person(viewer.accountId),
      now: invitation.createdAt,
    },
    { ...invitation, tenantId: d.ownerId },
  );
  return {
    invited: {
      ...shape,
      ref_patterns: invitation.refs,
      paths: invitation.paths,
    },
  };
}

/** GitHub's `affiliation` of `GET /repos/:owner/:repo/collaborators`. */
export type Affiliation = Reach.Affiliation;

/** One source of a collaborator's role (ours, as main's people page shows them). */
export interface SourceShape {
  readonly kind: Reach.Source["kind"];
  readonly team?: string;
  /** For `maker`: the login of the agent that made it, whose role here it acts with. */
  readonly maker?: string;
  readonly role_name: Reach.Role;
}

/** A collaborator as GitHub lists one, with where its role comes from. */
export type CollaboratorShape = ReturnType<typeof simpleUser> & {
  readonly permissions: ReturnType<typeof permissionsOf>;
  readonly role_name: Reach.Role | "none";
  readonly ref_patterns: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly sources: readonly SourceShape[];
  /**
   * An agent's only (main's): whose role caps it here and to what (null: no role), or null when
   * nothing is taken away. A trimmed page shows no limits.
   */
  readonly limited_by?: {
    readonly login: string;
    readonly role_name: Reach.Role | null;
  } | null;
};

/**
 * `GET /repos/:owner/:repo/collaborators?affiliation=`: who holds a role on the repository, by
 * login, each with its role and its sources (a team by slug, an agent's maker by login), a page at a time. The owner's Tenant
 * decides who may see what: a reader who reads it only because it's public is refused (403); one
 * outside the owning org who can't write sees direct grants and the owner (`trimmed`). An account
 * the directory doesn't name (deleted since its grant) isn't listed. Calls: directory repoByName,
 * Tenant people, the page's names (3).
 */
export async function listCollaborators(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery & { readonly affiliation?: Affiliation | undefined },
): Promise<Page<CollaboratorShape> & { readonly trimmed: boolean }> {
  signedIn(deps);
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "people") ?? null;
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  // A repository's Tenant is its owner's; an agent's own repositories aren't reached this way yet.
  if (isAgentId(d.ownerId))
    throw invalid("an agent's repositories list no collaborators yet");
  const answer = await tenantPeople(
    deps.tenant,
    { tenantId: d.ownerId },
    { repoId: d.id, affiliation: q.affiliation ?? "all", after, limit, skip },
  );
  const { accounts, retired } = await namesOf(
    deps,
    [],
    answer.people.flatMap((p) => [
      p.accountId,
      ...(p.limitedBy === null ? [] : [p.limitedBy.accountId]),
      ...p.sources.flatMap((s) => (s.maker === undefined ? [] : [s.maker])),
    ]),
  );
  const items: CollaboratorShape[] = [];
  for (const p of answer.people) {
    const a = accounts.get(p.accountId);
    if (a === undefined) continue;
    // An agent of another home's that another made is kept a while after it retires there.
    if (retired.has(p.accountId) && p.sources.every((s) => s.kind === "maker"))
      continue;
    items.push({
      ...simpleUser(deps.origin, a),
      permissions: permissionsOf(p.role),
      // As the permission endpoint says it: an agent capped to nothing has none.
      role_name: p.role ?? "none",
      ref_patterns: p.refs,
      paths: p.paths,
      sources: p.sources.map((s): SourceShape => ({
        kind: s.kind,
        ...(s.team === undefined ? {} : { team: s.team }),
        ...(s.maker === undefined
          ? {}
          : { maker: accounts.get(s.maker)?.login ?? "ghost" }),
        role_name: s.role,
      })),
      ...(isAgentId(p.accountId)
        ? {
            limited_by:
              p.limitedBy === null
                ? null
                : {
                    login:
                      accounts.get(p.limitedBy.accountId)?.login ?? "ghost",
                    role_name: p.limitedBy.role,
                  },
          }
        : {}),
    });
  }
  return {
    items,
    next: answer.next === null ? null : cursorOf("people", answer.next),
    trimmed: answer.trimmed,
  };
}

/**
 * `DELETE /repos/:owner/:repo/collaborators/:username`: the direct grant withdrawn by the owner's
 * Tenant on the caller's seal (a repository admin), at once; an agent that acts with its maker's
 * role is shut out of the repository, until PUT gives it one. Calls: the repository and the login in
 * one directory batch (1), the Tenant (1).
 */
export async function deleteCollaborator(
  deps: Deps,
  owner: string,
  name: string,
  username: string,
): Promise<void> {
  signedIn(deps);
  const found = await writeNames(deps, owner, name, [username]);
  const d = found.repo;
  if (isAgentId(d.ownerId)) {
    // Read to the caller first (1 call, on this path alone): a stranger gets the 404 a missing
    // repository gets, not a 422 that says a private one exists.
    await deps.repo.get({ repoId: d.id });
    throw invalid("an agent's repositories take no collaborators yet");
  }
  await deleteAccess(
    deps.tenant,
    { tenantId: d.ownerId },
    d.id,
    found.ids.get(username.toLowerCase()) ?? 0,
  );
}
