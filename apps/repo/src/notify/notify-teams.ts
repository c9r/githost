// The teams a write @mentions, told to their members by notify (team_mention): read from the
// repository owner's org Tenant as membership stands, never from a copy, so a member who joined a
// moment ago is told. The write makes one bounded call however many teams the text names and however
// big they are, and tells the first page with its event. Each later page is one notify/team-page
// message, one call, until everyone is told. A first call that fails leaves it all to the queue, so
// the write goes ahead and the mention isn't lost.
// No call when the text names no team, or when an agent owns the repository (its owner is no
// Tenant, so it has no teams). The handler calls `expand` after authorizing and before its
// transaction. Who may read a private repository is the Inbox's settle to decide, as for every
// reason. The org expands them only for a writer who is its member (main's readersOf): anyone else,
// an outside collaborator or a commenter on a public repository, notifies no team.
import * as IssuesRefs from "../issues/issues-refs.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Notify from "./notify.ts";

const NONE: Notify.TeamMentions = { members: [], rest: null };

/** Whom the owner org's teams `slugs` hold between them, once each: the first page, and the rest. */
async function expandTeamMentions(
  context: Repo.Context,
  slugs: readonly string[],
  actorId: Repo.AccountId,
): Promise<Notify.TeamMentions> {
  const { ownerId, tenantId, repoId } = context.entity;
  if (slugs.length === 0 || ownerId !== tenantId) return NONE;
  try {
    const page = await context.ports.tenant.expandTeams(
      ownerId,
      slugs,
      actorId,
      0,
    );
    return {
      members: page.members,
      rest: page.next === null ? null : { slugs, after: page.next },
    };
  } catch (error) {
    console.error("notify: team mentions left to the queue", repoId, error);
    return { members: [], rest: { slugs, after: 0 } };
  }
}

/**
 * The teams among `slugs` that `before`, an edited text as it was, didn't already mention: an edit
 * tells a team once, not every time its text is touched. A name in code isn't a mention, as the
 * fronts read it. The repository's owner isn't named here, so `@anyone/<slug>` in the old text
 * counts as the team: where it meant another owner's, the team the edit adds isn't told.
 */
function newlyMentioned(
  slugs: readonly string[],
  before: string,
): readonly string[] {
  if (slugs.length === 0) return slugs;
  const named = new Set(
    [...IssuesRefs.prose(before).matchAll(/@[\w-]+\/([\w.-]+)/g)].map((m) =>
      (m[1] ?? "").toLowerCase().replace(/[._-]+$/, ""),
    ),
  );
  return slugs.filter((s) => !named.has(s.toLowerCase()));
}

export { NONE, expandTeamMentions as expand, newlyMentioned };
