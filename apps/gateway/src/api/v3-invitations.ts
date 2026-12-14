// Repository invitations (threat review H6; docs/api/v3.md, "Repository invitations"). Adding
// someone to a repository gives them its code and a say in it, so it is their own act: an admin's
// PUT collaborator invites them, and they accept or decline. Added at once, with nothing to
// accept: agents owned by the inviter or by the repository's owner (by account id), anyone who
// already holds the role or more, and the acceptance endpoints. Nobody else, site admins included.
//
// The Repo DO keeps each pending invitation (and what accepting grants); the invitee's Account DO
// holds a copy, so GET /user/repository_invitations reads one DO. Calls per handler are fixed and
// named on each.
import { repoHtmlUrl } from "../accounts/names";
import {
  MAX_HELD_INVITATIONS,
  type OrgInvitation,
  type OrgInvitationHeld,
  type RepoInvitationHeld,
} from "../accounts/account";
import { setMembership } from "../accounts/orgs";
import type { EventActor } from "../events/emit";
import type { Role } from "../auth/actions";
import { repoStub, accountStub, accountStubByLogin } from "../env";
import type { Delivery } from "../events/inbox";
import { inboxStub } from "../events/notify";
import type { AccountRef } from "../directory/directory";
import type { Actor } from "../repo";
import type { Collaborator, Invitation } from "../repo/access";
import { iso, simpleUser } from "./shapes";
import {
  ghBody,
  ghFail,
  ghJson,
  noContent,
  pageResponse,
  paging,
  routeRepo,
  type Route,
  type V3Ctx,
} from "./v3";
import { lookupAccounts } from "../registry-client";
import { query } from "../issues/http";

const R = "/repos/:owner/:repo";
const TO_GITHUB: Record<Role, string> = {
  admin: "admin",
  maintain: "maintain",
  write: "write",
  triage: "triage",
  read: "read",
};

/** A new invitation's id: random, and safe in JSON (53 bits); it names the invitation everywhere. */
export const newInvitationId = (): number => {
  const [hi, lo] = crypto.getRandomValues(new Uint32Array(2));
  const id = (hi! & 0x1fffff) * 0x1_0000_0000 + lo!;
  return id === 0 ? 1 : id;
};

/**
 * An agent's owner (login), and whether it may be added at once: only if its owner (by account
 * id) is the inviter or the repository's owner. 1 call (the agent's Account DO) for agents; none otherwise.
 */
async function agentOwner(
  c: Pick<V3Ctx, "env" | "subject">,
  a: AccountRef,
  ids: (number | null | undefined)[],
): Promise<{ owner: string | null; direct: boolean }> {
  // An agent with no owner (only administrators make them, POST /api/principals) is the site's:
  // a site admin, its keeper, adds it at once.
  if (a.type === "Bot" && a.owner === null)
    return { owner: null, direct: c.subject.siteAdmin };
  if (a.type !== "Bot") return { owner: null, direct: false };
  const p = await accountStub(c.env, a).profile();
  if (p === null || p.id !== a.id) return { owner: null, direct: false };
  return {
    owner: p.owner,
    direct:
      p.ownerId != null && ids.some((id) => id != null && id === p.ownerId),
  };
}

export type Invited = { added: Role | null } | { invitation: Invitation };

/**
 * Add `a` as a collaborator, or invite them (see the top of this file). An invitation is held by
 * the invitee's Account DO, and for an agent by its owner's too, who answers for it; one
 * notification goes to whoever answers it. At most 6 calls: the agent check, the Repo DO, two
 * Account DOs and the inbox. 422 past the day's cap on new invitations, or when a holder already
 * holds MAX_HELD_INVITATIONS (then up to 3 more calls withdraw it).
 */
export async function inviteOrAdd(
  c: Pick<V3Ctx, "env" | "subject" | "policy" | "repo" | "full" | "origin">,
  a: AccountRef,
  grant: { role: Role; refs: string[] | null; paths: string[] | null },
  by: Actor,
): Promise<Invited> {
  const col: Collaborator & { id: number } = {
    login: a.login,
    type: a.type,
    role: grant.role,
    refs: grant.refs,
    paths: grant.paths,
    id: a.id,
  };
  const ag = await agentOwner(c, a, [c.subject.id, c.policy!.ownerId]);
  if (ag.direct) return { added: await c.repo.setCollaborator(col, by) };
  const out = await c.repo.inviteCollaborator(
    { ...col, owner: ag.owner },
    by,
    newInvitationId(),
  );
  if ("limited" in out)
    return ghFail(
      422,
      "this repository has made as many invitations as it may today; try again tomorrow",
    );
  if ("added" in out) return out;
  const inv = out.invitation;
  const held: RepoInvitationHeld = {
    id: inv.id,
    repo: routeRepo(c).full,
    repoId: c.policy!.id,
    invitee: { id: a.id, login: a.login, type: a.type },
    owner: ag.owner,
    role: inv.role,
    inviter: inv.inviter,
    inviterId: inv.inviterId,
    createdAt: inv.createdAt,
    expiresAt: inv.expiresAt,
  };
  const who = holders(a.login, ag.owner);
  const ok = await Promise.all(
    who.map((l) => accountStubByLogin(c.env, l).holdRepoInvitation(held)),
  );
  if (ok.includes(false)) {
    // A holder is full: withdraw it everywhere (it still counted toward the repository's day).
    await Promise.all([
      c.repo.removeInvitation(inv.id),
      ...who
        .filter((_, i) => ok[i] === true)
        .map((l) => accountStubByLogin(c.env, l).dropRepoInvitation(inv.id)),
    ]);
    return ghFail(
      422,
      `${ag.owner !== null && ok[1] !== true ? ag.owner : a.login} has too many pending invitations (${MAX_HELD_INVITATIONS}); they can accept or decline some first`,
    );
  }
  if (!out.renewed) {
    const to = ag.owner ?? a.login;
    const d: Delivery = {
      login: to,
      event: `invitation-${inv.id}`,
      repo: {
        id: c.policy!.id,
        full_name: routeRepo(c).full,
        visibility: c.policy!.visibility,
      },
      subject: {
        type: "RepositoryInvitation",
        title:
          ag.owner !== null
            ? `Invitation for ${a.login} to join ${routeRepo(c).full}`
            : `Invitation to join ${routeRepo(c).full}`,
        url: `${c.origin}/api/v3/user/repository_invitations/${inv.id}`,
      },
      reason: "invitation",
      actor: {
        login: by.name,
        type: c.subject.type === "Bot" ? "Bot" : "User",
      },
      at: inv.createdAt,
    };
    await inboxStub(c.env, to).deliver(d);
  }
  return { invitation: inv };
}

/** Who holds a copy of an invitation: the invitee, and an agent's owner. */
const holders = (invitee: string, owner: string | null): string[] =>
  owner === null ? [invitee] : [invitee, owner];

/** GitHub's repository-invitation shape. */
export function invitationShape(
  origin: string,
  repo: { id: number; full: string; owner: string; name: string },
  inv: {
    id: number;
    role: Role;
    inviter: string;
    inviterId: number | null;
    createdAt: number;
    expiresAt: number;
  },
  invitee: { id: number; login: string; type: string },
) {
  return {
    id: inv.id,
    repository: {
      id: repo.id,
      name: repo.name,
      full_name: repo.full,
      url: `${origin}/api/v3/repos/${repo.full}`,
      html_url: repoHtmlUrl(origin, repo),
    },
    invitee: simpleUser(origin, {
      id: invitee.id,
      login: invitee.login,
      type: invitee.type === "Bot" ? "Bot" : "User",
    }),
    inviter: simpleUser(origin, {
      id: inv.inviterId ?? undefined,
      login: inv.inviter,
      type: "User",
    }),
    permissions: TO_GITHUB[inv.role],
    created_at: iso(inv.createdAt),
    expired: inv.expiresAt <= Date.now(),
    url: `${origin}/api/v3/user/repository_invitations/${inv.id}`,
    html_url: repoHtmlUrl(origin, repo),
    // Ours: when it expires.
    expires_at: iso(inv.expiresAt),
  };
}

const repoOf = (c: V3Ctx) => ({
  id: c.policy!.id,
  full: routeRepo(c).full,
  owner: routeRepo(c).owner,
  name: routeRepo(c).name,
});

const idParam = (s: string | undefined): number => {
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : ghFail(404, "Not Found");
};

/** `GET /repos/:owner/:repo/invitations` (admins): pending invitations. 1 call. */
async function listRepoInvitations(c: V3Ctx): Promise<Response> {
  const all = await c.repo.invitations();
  return ghJson(
    all.map((i) =>
      invitationShape(c.origin, repoOf(c), i, {
        id: i.accountId,
        login: i.login,
        type: i.type,
      }),
    ),
  );
}

/** `DELETE /repos/:owner/:repo/invitations/:id` (admins): 204 whether or not it was pending. 2–3 calls. */
async function deleteRepoInvitation(c: V3Ctx): Promise<Response> {
  const inv = await c.repo.removeInvitation(idParam(c.params.invitation_id));
  if (inv !== null)
    await Promise.all(
      holders(inv.login, inv.owner).map((l) =>
        accountStubByLogin(c.env, l).dropRepoInvitation(inv.id),
      ),
    );
  return noContent();
}

/** Accepting and declining are the invitee's own: a session or a full-access token, never a fine-grained one. */
function ownCredential(c: V3Ctx): void {
  // An id of 0 is none (the anonymous subject's, or an account without one yet).
  if (c.subject.type === "Anonymous" || c.subject.id === null)
    ghFail(401, "Requires authentication");
  if (c.subject.token !== null || c.subject.job !== undefined)
    ghFail(
      403,
      "accepting or declining an invitation needs a session or a full-access token",
    );
}

/**
 * Whose invitations: the caller's (`/user/…`), or an agent's (`/users/:username/…`), which its
 * owner answers for it, or for an org's agent the org's owners, as they manage its tokens (an
 * agent's own tokens are fine-grained). Site admins don't. 0 calls for the caller's; 1–2 for an agent.
 */
async function invitee(
  c: V3Ctx,
): Promise<{ id: number; login: string; type: string }> {
  const u = c.params.username;
  const me = c.subject.id;
  if (me === null) return ghFail(401, "Requires authentication");
  if (u === undefined || u.toLowerCase() === c.subject.login.toLowerCase())
    return { id: me, login: c.subject.login, type: c.subject.type };
  const p = await accountStubByLogin(c.env, u).profile();
  if (p === null || p.type !== "Bot" || p.owner === null)
    return ghFail(404, "Not Found");
  let ok =
    p.ownerId != null
      ? p.ownerId === c.subject.id
      : p.owner.toLowerCase() === c.subject.login.toLowerCase();
  if (!ok)
    ok =
      (await accountStubByLogin(c.env, p.owner).ownerView(c.subject.login))
        ?.membership?.role === "owner";
  if (!ok) ghFail(404, "Not Found");
  return { id: p.id, login: p.login, type: p.type };
}

/**
 * `GET /user/repository_invitations`: the caller's pending invitations and their agents', each
 * with its `invitee` (≤ 100); or an agent's (`/users/:agent/…`). 1 call (2–3 for an agent's).
 */
async function listUserInvitations(c: V3Ctx): Promise<Response> {
  if (c.subject.id === null) ghFail(401, "Requires authentication");
  const who = await invitee(c);
  const held = (await accountStub(c.env, who).repoInvitations()).filter((h) =>
    mayAnswer(h, who),
  );
  return ghJson(
    held.map((h) => invitationShape(c.origin, heldRepo(h), h, h.invitee)),
  );
}

/** `who` holds `h` as its invitee, or as the owner of the agent it invites. */
const mayAnswer = (h: RepoInvitationHeld, who: { id: number; login: string }) =>
  h.invitee.id === who.id ||
  (h.owner !== null && h.owner.toLowerCase() === who.login.toLowerCase());

const heldRepo = (h: RepoInvitationHeld) => {
  const i = h.repo.indexOf("/");
  return {
    id: h.repoId,
    full: h.repo,
    owner: h.repo.slice(0, i),
    name: h.repo.slice(i + 1),
  };
};

/** The invitation `id` that `who` holds and may answer, or null. 1 call. */
async function held(
  c: V3Ctx,
  who: { id: number; login: string },
  id: number,
): Promise<RepoInvitationHeld | null> {
  const [h] = await accountStub(c.env, who).repoInvitations(id);
  return h !== undefined && mayAnswer(h, who) ? h : null;
}

/**
 * `PATCH /user/repository_invitations/:id`: accept, the caller's own or (as its owner) an agent's;
 * or `/users/:agent/…`. 204; 404 if it isn't theirs, was withdrawn, or has expired. 3–4 calls (2 more for `/users/:agent`).
 */
async function acceptInvitation(c: V3Ctx): Promise<Response> {
  ownCredential(c);
  const id = idParam(c.params.invitation_id);
  const h = await held(c, await invitee(c), id);
  if (h === null) return ghFail(404, "Not Found");
  const by: Actor = {
    repo: h.repo,
    name: c.actor.name,
    kind: c.actor.kind,
    ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
  };
  const inv = await repoStub(c.env, h.repo).acceptInvitation(
    id,
    h.invitee.id,
    by,
  );
  await Promise.all(
    holders(h.invitee.login, h.owner).map((l) =>
      accountStubByLogin(c.env, l).dropRepoInvitation(id),
    ),
  );
  if (inv === null) ghFail(404, "Not Found");
  return noContent();
}

/** `DELETE /user/repository_invitations/:id` (or an agent's): decline. 204 whether or not it was pending. 3–4 calls. */
async function declineInvitation(c: V3Ctx): Promise<Response> {
  ownCredential(c);
  const id = idParam(c.params.invitation_id);
  const h = await held(c, await invitee(c), id);
  if (h === null) return noContent();
  await Promise.all([
    repoStub(c.env, h.repo).removeInvitation(id, h.invitee.id),
    ...holders(h.invitee.login, h.owner).map((l) =>
      accountStubByLogin(c.env, l).dropRepoInvitation(id),
    ),
  ]);
  return noContent();
}

// ---- organizations: the same rule for memberships ----

type OrgRef = { id: number; login: string };

/**
 * Make `a` a member of `org`, or invite them: direct for agents the inviter or the org owns (by
 * id), and for members already (a role change). At most 6 calls, as inviteOrAdd.
 */
export async function inviteMemberOrAdd(
  c: Pick<V3Ctx, "env" | "subject" | "origin">,
  org: OrgRef,
  a: AccountRef,
  role: "member" | "owner",
  by: EventActor,
): Promise<{ added: true } | { invitation: OrgInvitation }> {
  // An id of 0 is none, as in inviteOrAdd.
  const ag = await agentOwner(c, a, [c.subject.id, org.id]);
  if (ag.direct)
    return (
      await setMembership(c.env, org.login, a.login, role, by), { added: true }
    );
  const out = await accountStub(c.env, org).inviteMember(
    { login: a.login, type: a.type, id: a.id, owner: ag.owner, role },
    by,
    newInvitationId(),
  );
  if ("limited" in out)
    return ghFail(
      422,
      "this organization has made as many invitations as it may today; try again tomorrow",
    );
  if ("added" in out)
    return (
      await accountStub(c.env, a).recordMembership(org.login, role),
      { added: true }
    );
  const inv = out.invitation;
  const held: OrgInvitationHeld = {
    id: inv.id,
    org: org.login,
    orgId: org.id,
    invitee: { id: a.id, login: a.login, type: a.type },
    owner: ag.owner,
    role: inv.role,
    inviter: inv.inviter,
    inviterId: inv.inviterId,
    createdAt: inv.createdAt,
    expiresAt: inv.expiresAt,
  };
  const who = holders(a.login, ag.owner);
  const ok = await Promise.all(
    who.map((l) => accountStubByLogin(c.env, l).holdOrgInvitation(held)),
  );
  if (ok.includes(false)) {
    await Promise.all([
      accountStub(c.env, org).removeOrgInvitation(inv.id),
      ...who
        .filter((_, i) => ok[i] === true)
        .map((l) => accountStubByLogin(c.env, l).dropOrgInvitation(inv.id)),
    ]);
    return ghFail(
      422,
      `${ag.owner !== null && ok[1] !== true ? ag.owner : a.login} has too many pending invitations (${MAX_HELD_INVITATIONS}); they can accept or decline some first`,
    );
  }
  if (!out.renewed) {
    const to = ag.owner ?? a.login;
    await inboxStub(c.env, to).deliver({
      login: to,
      event: `org-invitation-${inv.id}`,
      // The inbox keys threads by repository; an org's invitation is the org's own thread.
      repo: { id: org.id, full_name: org.login, visibility: "private" },
      subject: {
        type: "OrganizationInvitation",
        title:
          ag.owner !== null
            ? `Invitation for ${a.login} to join ${org.login}`
            : `Invitation to join ${org.login}`,
        url: `${c.origin}/api/v3/user/memberships/orgs/${org.login}`,
      },
      reason: "invitation",
      actor: { login: by.login, type: by.type },
      at: inv.createdAt,
    });
  }
  return { invitation: inv };
}

/** GitHub's org membership, active or pending. */
export function membershipShape(
  origin: string,
  org: { id: number | null; login: string },
  user: { id: number; login: string; type: string },
  role: "member" | "owner",
  state: "active" | "pending",
  /** A pending one's: who invited (ours; GitHub's invitation objects carry it, its memberships don't). */
  inviter?: { login: string; id: number | null },
) {
  return {
    ...(inviter !== undefined
      ? {
          inviter: simpleUser(origin, {
            id: inviter.id ?? undefined,
            login: inviter.login,
            type: "User",
          }),
        }
      : {}),
    url: `${origin}/api/v3/orgs/${encodeURIComponent(org.login)}/memberships/${encodeURIComponent(user.login)}`,
    state,
    role: role === "owner" ? "admin" : "member",
    organization_url: `${origin}/api/v3/orgs/${encodeURIComponent(org.login)}`,
    organization: simpleUser(origin, {
      id: org.id,
      login: org.login,
      type: "Organization",
    }),
    user: simpleUser(origin, {
      id: user.id,
      login: user.login,
      type: user.type === "Bot" ? "Bot" : "User",
    }),
  };
}

/** GitHub's organization invitation (GET /orgs/:org/invitations), plus our `expires_at`. */
function orgInvitationShape(origin: string, inv: OrgInvitation) {
  return {
    id: inv.id,
    login: inv.login,
    email: null,
    role: inv.role === "owner" ? "admin" : "direct_member",
    created_at: iso(inv.createdAt),
    inviter: simpleUser(origin, {
      id: inv.inviterId ?? undefined,
      login: inv.inviter,
      type: "User",
    }),
    team_count: 0,
    invitation_source: "member",
    expires_at: iso(inv.expiresAt),
  };
}

/** The org by login, and whether the caller owns it; 404 for anyone but its owners. 2 calls. */
async function ownedOrg(c: V3Ctx): Promise<OrgRef> {
  const o = accountStubByLogin(c.env, c.params.org ?? "");
  const [p, v] = await Promise.all([o.profile(), o.ownerView(c.subject.login)]);
  if (
    p === null ||
    p.type !== "Organization" ||
    v?.membership?.role !== "owner"
  )
    return ghFail(404, "Not Found");
  return { id: p.id, login: p.login };
}

/** `GET /orgs/:org/invitations` (owners): pending invitations, oldest first. 2 calls. */
async function listOrgInvitations(c: V3Ctx): Promise<Response> {
  const org = await ownedOrg(c);
  return ghJson(
    (await accountStub(c.env, org).orgInvitations()).map((i) =>
      orgInvitationShape(c.origin, i),
    ),
  );
}

/** `DELETE /orgs/:org/invitations/:id` (owners): cancelled; 204 whether or not it was pending. 3–4 calls. */
async function deleteOrgInvitation(c: V3Ctx): Promise<Response> {
  const org = await ownedOrg(c);
  const inv = await accountStub(c.env, org).removeOrgInvitation(
    idParam(c.params.invitation_id),
  );
  if (inv !== null)
    await Promise.all(
      holders(inv.login, inv.owner).map((l) =>
        accountStubByLogin(c.env, l).dropOrgInvitation(inv.id),
      ),
    );
  return noContent();
}

const heldOrg = (h: OrgInvitationHeld): OrgRef => ({
  id: h.orgId,
  login: h.org,
});

/**
 * `GET /user/memberships/orgs`: the caller's memberships, pending (theirs and their agents', at
 * most MAX_HELD_INVITATIONS, read whole) then active (by org, the page's share read from the
 * caller's Account DO); `?state=` narrows. Or an agent's (`/users/:agent/…`, pending only).
 * Paged by `page`/`per_page` (100 a page by default). 1–3 calls (2 more for an agent's).
 */
async function listUserMemberships(c: V3Ctx): Promise<Response> {
  if (c.subject.id === null) ghFail(401, "Requires authentication");
  const who = await invitee(c);
  const state = c.url.searchParams.get("state");
  const me = accountStub(c.env, who);
  // 100 a page unless asked: every pending invitation (at most MAX_HELD_INVITATIONS) on the first.
  const p = paging(c.url, MAX_HELD_INVITATIONS);
  const from = (p.page - 1) * p.perPage;
  const held =
    state === "active"
      ? []
      : (await me.heldOrgInvitations()).filter((h) => mayAnswerOrg(h, who));
  const pending = held.slice(from, from + p.perPage);
  // The active ones fill the page past the pending: one past it, to know whether there's more.
  const room = p.perPage - pending.length;
  const rows =
    state === "pending" || c.params.username !== undefined
      ? []
      : await me.memberships("", room + 1, Math.max(0, from - held.length));
  const active = rows.slice(0, room);
  const more = held.length > from + p.perPage || rows.length > room;
  const ids =
    active.length > 0
      ? new Map(
          (
            await lookupAccounts(
              c.env,
              active.map((m) => m.org),
            )
          ).map((a) => [a.login.toLowerCase(), a.id]),
        )
      : new Map<string, number>();
  return pageResponse(
    c,
    p,
    [
      ...pending.map((h) =>
        membershipShape(c.origin, heldOrg(h), h.invitee, h.role, "pending", {
          login: h.inviter,
          id: h.inviterId,
        }),
      ),
      ...active.map((m) =>
        membershipShape(
          c.origin,
          { id: ids.get(m.org.toLowerCase()) ?? 0, login: m.org },
          who,
          m.role,
          "active",
        ),
      ),
    ],
    more,
  );
}

const mayAnswerOrg = (
  h: OrgInvitationHeld,
  who: { id: number; login: string },
) =>
  h.invitee.id === who.id ||
  (h.owner !== null && h.owner.toLowerCase() === who.login.toLowerCase());

/** The pending invitation to `org` that `who` may answer: its own first, else an agent's (`?invitee=` picks one). 1 call. */
async function heldFor(
  c: V3Ctx,
  who: { id: number; login: string },
  org: string,
): Promise<OrgInvitationHeld | null> {
  const all = (await accountStub(c.env, who).heldOrgInvitations(org)).filter(
    (h) => mayAnswerOrg(h, who),
  );
  const pick = query(c.url, "invitee")?.toLowerCase();
  return (
    all.find((h) =>
      pick === undefined
        ? h.invitee.id === who.id
        : h.invitee.login.toLowerCase() === pick,
    ) ?? (pick === undefined && all.length === 1 ? all[0]! : null)
  );
}

/** `GET /user/memberships/orgs/:org`: the caller's membership, active, or pending (an invitation). 1–2 calls. */
async function getUserMembership(c: V3Ctx): Promise<Response> {
  if (c.subject.id === null) ghFail(401, "Requires authentication");
  const who = await invitee(c);
  const h = await heldFor(c, who, c.params.org ?? "");
  if (h !== null)
    return ghJson(
      membershipShape(c.origin, heldOrg(h), h.invitee, h.role, "pending", {
        login: h.inviter,
        id: h.inviterId,
      }),
    );
  const m =
    c.params.username === undefined
      ? await accountStub(c.env, who).membership(c.params.org ?? "")
      : null;
  if (m === null) return ghFail(404, "Not Found");
  const [o] = await lookupAccounts(c.env, [m.org]);
  return ghJson(
    membershipShape(
      c.origin,
      { id: o?.id ?? null, login: m.org },
      who,
      m.role,
      "active",
    ),
  );
}

/**
 * `PATCH /user/memberships/orgs/:org` `{state: "active"}`: accept (the caller's own, or as its
 * owner an agent's: `?invitee=` names it when several). The membership, 200. 4–5 calls.
 */
async function acceptOrgInvitation(c: V3Ctx): Promise<Response> {
  ownCredential(c);
  const b = await ghBody(c.req);
  if (b.state !== "active") ghFail(422, "state must be active");
  const h = await heldFor(c, await invitee(c), c.params.org ?? "");
  if (h === null) return ghFail(404, "Not Found");
  const actor: EventActor = {
    id: c.subject.id,
    login: c.subject.login,
    type: c.subject.type === "Bot" ? "Bot" : "User",
  };
  const inv = await accountStubByLogin(c.env, h.org).acceptOrgInvitation(
    h.id,
    h.invitee.id,
    actor,
  );
  await Promise.all(
    holders(h.invitee.login, h.owner).map((l) =>
      accountStubByLogin(c.env, l).dropOrgInvitation(
        h.id,
        inv !== null && l.toLowerCase() === h.invitee.login.toLowerCase()
          ? { org: h.org, role: inv.role }
          : undefined,
      ),
    ),
  );
  if (inv === null) return ghFail(404, "Not Found");
  return ghJson(
    membershipShape(c.origin, heldOrg(h), h.invitee, inv.role, "active"),
  );
}

/** `DELETE /user/memberships/orgs/:org` (ours: GitHub declines by email): decline. 204. 3–4 calls. */
async function declineOrgInvitation(c: V3Ctx): Promise<Response> {
  ownCredential(c);
  const h = await heldFor(c, await invitee(c), c.params.org ?? "");
  if (h === null) return noContent();
  await Promise.all([
    accountStubByLogin(c.env, h.org).removeOrgInvitation(h.id, h.invitee.id),
    ...holders(h.invitee.login, h.owner).map((l) =>
      accountStubByLogin(c.env, l).dropOrgInvitation(h.id),
    ),
  ]);
  return noContent();
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/invitations`,
    action: "members:admin",
    handler: listRepoInvitations,
  },
  {
    method: "DELETE",
    pattern: `${R}/invitations/:invitation_id`,
    action: "members:admin",
    handler: deleteRepoInvitation,
  },
  {
    method: "GET",
    pattern: "/user/repository_invitations",
    action: "user",
    handler: listUserInvitations,
  },
  {
    method: "PATCH",
    pattern: "/user/repository_invitations/:invitation_id",
    action: "user",
    handler: acceptInvitation,
  },
  {
    method: "DELETE",
    pattern: "/user/repository_invitations/:invitation_id",
    action: "user",
    handler: declineInvitation,
  },
  // An agent's, answered by its owner (ours: GitHub has no agents).
  {
    method: "GET",
    pattern: "/users/:username/repository_invitations",
    action: "user",
    handler: listUserInvitations,
  },
  {
    method: "PATCH",
    pattern: "/users/:username/repository_invitations/:invitation_id",
    action: "user",
    handler: acceptInvitation,
  },
  {
    method: "DELETE",
    pattern: "/users/:username/repository_invitations/:invitation_id",
    action: "user",
    handler: declineInvitation,
  },
  {
    method: "GET",
    pattern: "/orgs/:org/invitations",
    action: "user",
    handler: listOrgInvitations,
  },
  {
    method: "DELETE",
    pattern: "/orgs/:org/invitations/:invitation_id",
    action: "user",
    handler: deleteOrgInvitation,
  },
  {
    method: "GET",
    pattern: "/user/memberships/orgs",
    action: "user",
    handler: listUserMemberships,
  },
  {
    method: "GET",
    pattern: "/user/memberships/orgs/:org",
    action: "user",
    handler: getUserMembership,
  },
  {
    method: "PATCH",
    pattern: "/user/memberships/orgs/:org",
    action: "user",
    handler: acceptOrgInvitation,
  },
  {
    method: "DELETE",
    pattern: "/user/memberships/orgs/:org",
    action: "user",
    handler: declineOrgInvitation,
  },
  {
    method: "GET",
    pattern: "/users/:username/memberships/orgs",
    action: "user",
    handler: listUserMemberships,
  },
  {
    method: "GET",
    pattern: "/users/:username/memberships/orgs/:org",
    action: "user",
    handler: getUserMembership,
  },
  {
    method: "PATCH",
    pattern: "/users/:username/memberships/orgs/:org",
    action: "user",
    handler: acceptOrgInvitation,
  },
  {
    method: "DELETE",
    pattern: "/users/:username/memberships/orgs/:org",
    action: "user",
    handler: declineOrgInvitation,
  },
];
