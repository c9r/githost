// V2's narrowing walk (program agents-tree.md "Narrowing is never silent"). An agent from before
// V2 gets its person as creator and chain, so authorize() now caps its role at the person's. The
// walk finds where that removed something it held: a page of the repositories its home tenant says
// it reaches, ≤ NARROW_PAGE per alarm, each asked once of its Repo DO (the same access() call
// authorize makes, with the chain), comparing its own role with the capped one. Off every request
// path; each alarm's calls are fixed (1 tenant + ≤ NARROW_PAGE repos), whatever the agent reaches.
import { rank, type Role } from "../auth/actions";
import { withOwner } from "../auth/authorize";
import { type ChainLink, roleOf, type Subject } from "../auth/can";
import { type Env, repoStub, tenantStub } from "../env";

export const NARROW_PAGE = 8;

export interface NarrowAgent {
  id: number;
  login: string;
  owner: string | null;
  ownerId: number | null;
  ownerType: "User" | "Bot" | "Organization" | null;
  chain: ChainLink[];
}

export interface NarrowRow {
  repo: string;
  was: Role;
  now: Role | null;
  by: string;
}

/** One page of the walk from `after` (a repository handle, "" first): what narrowed, and the next cursor (null: done). */
export async function narrowPage(
  env: Env,
  a: NarrowAgent,
  after: string,
): Promise<{ rows: NarrowRow[]; next: string | null }> {
  const lastLink = a.chain.at(-1);
  if (a.ownerId === null || lastLink === undefined)
    return { rows: [], next: null };
  const page = await tenantStub(env, a.ownerId).repoPage(
    {
      name: a.login,
      admin: false,
      repos: "all",
      grant: "all",
      home: a.ownerId,
    },
    after,
    NARROW_PAGE + 1,
  );
  const mine = page.slice(0, NARROW_PAGE);
  const links = a.chain.map((l) => l.login);
  const base: Subject = {
    id: a.id,
    login: a.login,
    type: "Bot",
    siteAdmin: false,
    owner: a.owner,
    ownerId: a.ownerId,
    ownerType: a.ownerType,
    orgs: {},
    chain: [],
    token: null,
  };
  const rows: NarrowRow[] = [];
  for (const r of mine) {
    const { part, owner } = await repoStub(env, r.name).access(
      a.login,
      true,
      {},
      links,
    );
    const { policy, orgs } = withOwner(part, owner, links);
    if (policy === null) continue;
    const me: Subject = { ...base, orgs: orgs ?? {} };
    const was = roleOf(me, policy);
    const now = roleOf({ ...me, chain: a.chain }, policy);
    if (was === null || rank(now) >= rank(was)) continue;
    // Who caps it: the nearest link whose own role is the capped one.
    const by =
      a.chain.find(
        (_, i) =>
          rank(roleOf({ ...me, chain: a.chain.slice(0, i + 1) }, policy)) ===
          rank(now),
      )?.login ?? lastLink.login;
    rows.push({ repo: r.name, was, now, by });
  }
  const lastMine = mine.at(-1);
  return {
    rows,
    next:
      page.length > NARROW_PAGE && lastMine !== undefined
        ? lastMine.name
        : null,
  };
}

/** The one notice to the agent's person: what narrowed, the first few by name. */
export function narrowNotice(
  agent: string,
  person: string,
  rows: { repo: string; was: Role; now: Role | null }[],
  total: number,
): string {
  const shown = rows
    .slice(0, 3)
    .map((r) => `${r.repo} (${r.was} → ${r.now ?? "no access"})`);
  const more = total > shown.length ? `, and ${total - shown.length} more` : "";
  return `${agent} is now limited to what ${person} can do: ${shown.join(", ")}${more}`;
}
