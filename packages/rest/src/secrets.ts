// What REST and the Settings pages both hold a secret's save to, before its store takes it: which repositories
// and agents it may be selected for, and where a held-back one goes.
import {
  isAgentId,
  namedByIdsWithRepos,
  type Reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import { heldBackHeaders } from "@githost/lib/secret-names";

/** Whose secret is selected: at an organization, only its own repositories may be. */
interface SecretOwner {
  readonly type: "User" | "Organization";
  readonly accountId: number;
}

const refuse = (field: string, id: number, what: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message:
      field +
      ": " +
      String(id) +
      " isn't " +
      what +
      " this secret can be selected for",
  });
};

/**
 * Every id a repository that's here (an organization's, its own) and every agent id an agent's: 422 otherwise,
 * in one answer for every refused id, so it never tells one that exists from one that doesn't. One directory
 * batch, none for none.
 */
async function checkSelections(
  directory: Reads,
  owner: SecretOwner,
  repoIds: readonly number[],
  agentIds: readonly number[],
): Promise<void> {
  if (repoIds.length === 0 && agentIds.length === 0) return;
  const named = await namedByIdsWithRepos(directory, agentIds, repoIds);
  for (const id of repoIds) {
    const r = named.repos.get(id);
    if (
      r === undefined ||
      (owner.type === "Organization" && r.ownerId !== owner.accountId)
    )
      refuse("selected_repository_ids", id, "a repository");
  }
  for (const id of agentIds)
    if (!isAgentId(id) || !named.agents.has(id))
      refuse("selected_agent_ids", id, "an agent");
}

/** A held-back place as its store takes it, the headers and calls left out filled in: the store checks the whole. */
const heldBackPlace = (
  name: string,
  p: {
    readonly hosts: unknown;
    readonly headers?: unknown;
    readonly calls?: unknown;
  },
): KeyPlace.Place =>
  ({
    hosts: p.hosts,
    headers: p.headers ?? heldBackHeaders(name),
    calls: p.calls ?? null,
  }) as KeyPlace.Place;

export type { SecretOwner };
export { checkSelections, heldBackPlace };
