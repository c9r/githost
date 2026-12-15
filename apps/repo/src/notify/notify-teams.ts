// The teams a write @mentions, expanded to their members for notify (team_mention): read from the
// repository owner's org Tenant as membership stands at the write, never from a copy, so a member
// who joined a moment ago is told. One bounded call however many teams the text names
// (Reach.MAX_MENTION_TEAMS, each answered to MAX_TEAM_MENTION_MEMBERS); none when it names none.
// The handler calls it after authorizing and before its transaction.
import type * as Repo from "../repo/repo.ts";

/** The accounts in the owner org's teams `slugs` names, once each, ascending. */
async function expandTeamMentions(
  context: Repo.Context,
  slugs: readonly string[],
): Promise<readonly Repo.AccountId[]> {
  if (slugs.length === 0) return [];
  const teams = await context.ports.tenant.expandTeams(
    context.entity.ownerId,
    slugs,
  );
  return [...new Set(teams.flatMap((t) => t.members))].sort((a, b) => a - b);
}

export { expandTeamMentions as expand };
