// An owned agent's place in its tree, as the gateway's agentTree answered it on the agent's user
// (apps/gateway/src/api/v3-accounts.ts): ours, on GitHub's user. auth's tree is ids only; its
// people and repositories are named in one directory batch.

import type {
  Cascade,
  Grant,
  Narrowed,
  Stopped,
  Tree,
} from "@githost/auth/agents";
import { iso } from "@githost/github-shapes/time";
import type { Deps } from "./deps.ts";
import { namesOf, type Names } from "./names.ts";

/** A cascade under way, in the gateway's wire names. */
function cascadeJson(c: Cascade) {
  if (c.kind === "retire")
    return {
      kind: c.kind,
      started_at: iso(c.startedAt),
      remaining: {
        phase: c.phase,
        children_moved: c.childrenMoved,
        items_handed: c.itemsHanded,
      },
    };
  return { kind: c.kind, started_at: iso(c.startedAt), revoked: c.revoked };
}

/** A login, or `#id` for one the directory no longer names, as the gateway's grantJson wrote a repository. */
const loginOf = (names: Names, id: number): string =>
  names.accounts.get(id)?.login ?? "#" + String(id);

/** A repository's `owner/name`, or `#id` for one the directory no longer names. */
function repoNameOf(names: Names, id: number): string {
  const d = names.repos.get(id);
  return d === undefined ? "#" + String(id) : d.owner + "/" + d.name;
}

/** The gateway's grantJson: repositories by `owner/name` ("all": everything its roles allow). */
function grantJson(g: Grant | null, names: Names) {
  if (g === null) return null;
  return {
    permissions: g.scopes,
    repositories:
      g.repos === "all" ? "all" : g.repos.map((id) => repoNameOf(names, id)),
    refs: g.refs,
    paths: g.paths,
    expires_at: iso(g.expiresAt),
  };
}

/** Where the chain capped a role the agent held. */
const narrowedJson = (n: Narrowed, names: Names) => ({
  repository: repoNameOf(names, n.repoId),
  was: n.was,
  now: n.now,
  limited_by: loginOf(names, n.byId),
  at: iso(n.at),
});

/** Why it's stopped: someone stopped it, or its creator left its organization. */
const stoppedJson = (s: Stopped, names: Names) =>
  s.reason === "stopped"
    ? { reason: s.reason, by: s.by, at: iso(s.at), why: s.why }
    : { reason: s.reason, org: loginOf(names, s.orgId) };

/** Every account id a tree names. */
function peopleOf(t: Tree): number[] {
  const ids = [...t.chain, ...(t.narrowed ?? []).map((n) => n.byId)];
  if (t.creatorId !== null) ids.push(t.creatorId);
  if (t.stopped?.reason === "creator_left") ids.push(t.stopped.orgId);
  return ids;
}

/** Every repository id a tree names: its grant's and its narrowings'. */
function reposOf(t: Tree): number[] {
  const g = t.grant?.grant ?? null;
  return [
    ...(g === null || g.repos === "all" ? [] : g.repos),
    ...(t.narrowed ?? []).map((n) => n.repoId),
  ];
}

/**
 * The agent's tree on its user: creator and chain (agents in it as `owner/name` Bots), retirement,
 * cascade and stop for anyone who sees the agent; its grant and narrowings when auth answered them,
 * which it does only for the near (the agent, its chain, its person owner, a site administrator),
 * so rest decides nothing here. Calls: the directory batch of its names (1; 0 for none).
 */
export async function agentTree(deps: Deps, t: Tree) {
  const names = await namesOf(deps, reposOf(t), peopleOf(t));
  const creator =
    t.creatorId === null ? undefined : names.accounts.get(t.creatorId);
  const out = {
    creator:
      creator === undefined ? null : { login: creator.login, id: creator.id },
    // A link the directory no longer names (a deletion in flight) is left out, never invented.
    chain: t.chain.flatMap((id) => {
      const a = names.accounts.get(id);
      return a === undefined
        ? []
        : [{ login: a.login, id: a.id, type: a.type }];
    }),
    // Retired: when, by whom (a login as it was then; null: auth, for nobody named), and what its
    // budget had left, given back to its creator (null: it had no budget).
    ...(t.retired === null
      ? {}
      : {
          retired_at: iso(t.retired.at),
          retired_by: t.retired.by,
          returned_usd:
            t.retired.returned === null ? null : t.retired.returned / 1_000_000,
        }),
    cascade: t.cascade === null ? null : cascadeJson(t.cascade),
    stopped: t.stopped === null ? null : stoppedJson(t.stopped, names),
  };
  return {
    ...out,
    ...(t.grant === undefined
      ? {}
      : { grant: grantJson(t.grant.grant, names) }),
    ...(t.narrowed === undefined
      ? {}
      : { narrowed: t.narrowed.map((n) => narrowedJson(n, names)) }),
    ...(t.narrowedMore === true ? { narrowed_truncated: true } : {}),
  };
}
