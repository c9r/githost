// The teams a write @mentions, expanded to their members for notify (team_mention): read from the
// repository owner's org Tenant as membership stands at the write, never from a copy, so a member
// who joined a moment ago is told. One bounded call however many teams the text names
// (Reach.MAX_MENTION_TEAMS); none when it names none, or when an agent owns the repository (its
// owner is no Tenant, so it has no teams). Each team answers at most MAX_TEAM_MENTION_MEMBERS
// members; a bigger one tells those, lowest ids first, and its `truncated` is logged, not raised.
// Only a notification depends on it, so a failed expansion is logged and the write goes ahead
// without team mentions. The handler calls it after authorizing and before its transaction.
// Who may read a private repository is the Inbox's settle to decide, as for every reason. The org
// expands them only for a writer who is its member (main's readersOf): anyone else, an outside
// collaborator or a commenter on a public repository, notifies no team.
import * as IssuesXref from "../issues/issues-xref.ts";
import type * as Repo from "../repo/repo.ts";

/** The accounts in the owner org's teams `slugs` names, once each, ascending. */
async function expandTeamMentions(
  context: Repo.Context,
  slugs: readonly string[],
  actorId: Repo.AccountId,
): Promise<readonly Repo.AccountId[]> {
  const { ownerId, tenantId, repoId } = context.entity;
  if (slugs.length === 0 || ownerId !== tenantId) return [];
  try {
    const teams = await context.ports.tenant.expandTeams(
      ownerId,
      slugs,
      actorId,
    );
    for (const t of teams.filter((t) => t.truncated))
      console.warn("notify: team mention truncated", repoId, t.slug);
    return [...new Set(teams.flatMap((t) => t.members))].sort((a, b) => a - b);
  } catch (error) {
    console.error("notify: team mentions not expanded", repoId, error);
    return [];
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
    [...IssuesXref.prose(before).matchAll(/@[\w-]+\/([\w.-]+)/g)].map((m) =>
      (m[1] ?? "").toLowerCase().replace(/[._-]+$/, ""),
    ),
  );
  return slugs.filter((s) => !named.has(s.toLowerCase()));
}

export { expandTeamMentions as expand, newlyMentioned };
