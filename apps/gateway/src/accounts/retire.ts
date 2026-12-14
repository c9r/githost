// Retiring an agent (V2-3; program agents-tree.md "Retiring hands back"). POST
// /api/v3/users/:agent/retire ends one agent and moves what it held up to its creator:
// - the agent is revoked at once and marked retired_at, for good; its login is never freed;
// - its children move up to its creator, with their chains re-stored (V2-2's reparent), and keep
//   working, each still within its own grant;
// - its open work, from its own Inbox involvement index, is handed to the creator (pulls/store.ts
//   handBack): assignments and review requests move, pull requests it authored gain the creator as
//   assignee, auto-merge it enabled is turned off;
// - later @mentions of it reach its nearest active ancestor (events/notify.ts).
// The moving happens on the retired agent's own Account DO alarm, a bounded page per alarm:
// children: its own list (V2-2; D1 1 per page while a list from before fills) + ≤ RETIRE_PAGE Account + Registry 1 + owner list 1 (V2-2);
// work:     Inbox 1 + ≤ RETIRE_PAGE Repo, and on the last page one notice (1 sendBatch).
import type { ChainLink, Subject } from "../auth/can";
import type { AccountInfo } from "./account";
import { type Env, repoStub, accountStubByLogin, ownerStub } from "../env";
import { registryWrite } from "../registry-client";
import type { EventActor } from "../events/emit";
import { inboxStub } from "../events/notify";
import type { Kind } from "../registry";
import type { OpenWork } from "../search/involve";
import { parseRepo } from "./names";

/** Items, or children, one alarm moves. */
export const RETIRE_PAGE = 8;

/** A retirement's progress, kept on the retired agent's account (account v7 `retire`). */
export interface RetireState {
  /** Who retired it. */
  by: EventActor;
  /** Who gets its children and its work: its creator (null: a root with nobody above it; nothing moves). */
  to: ChainLink | null;
  started_at: number;
  phase: "children" | "work" | "done";
  /** The phase's cursor: a child's login, or the Inbox involved row id. */
  after: string | number;
  /** Children moved so far. */
  children: number;
  /** Items handed back so far (any role moved). */
  handed: number;
  /** Items seen so far (open when the index said so). */
  seen: number;
  /** Items in repositories `to` can't reach: the retired agent left them, and nobody was added. */
  unreached: number;
  /** Items whose 10 assignees left no room for `to`: the retired agent left them, nobody was added. */
  full: number;
  /** Its owner's list shows it revoked. */
  listed: boolean;
  /** V9: what it left unspent went back to its creator. */
  budget?: boolean | undefined;
  /** `to` as a request's subject (its grant and chain, from its account once): its reach in each repository. */
  toSubject?: Subject | undefined;
}

/** `to`'s account as the Repo DO resolves its role (V2: grant and chain; memberships come from the owner there). */
export function subjectOf(a: AccountInfo): Subject {
  return {
    id: a.id,
    login: a.login,
    type: a.type === "Bot" ? "Bot" : "User",
    siteAdmin: a.siteAdmin,
    owner: a.owner,
    ownerId: a.ownerId ?? undefined,
    ownerType: a.ownerType,
    orgs: {},
    token: null,
    ...(a.type === "Bot" ? { grant: a.grant ?? undefined } : {}),
    chain: a.type === "Bot" ? a.chain : [],
  };
}

export const kindOf = (t: string): Kind => (t === "Bot" ? "agent" : "user");

/** What the agent's page shows while a retirement runs (agents-tree.md "A cascade in progress is visible"). */
export function cascadeOf(s: RetireState | undefined): {
  kind: "retire";
  started_at: string;
  remaining: {
    phase: "children" | "work";
    children_moved: number;
    items_handed: number;
  };
} | null {
  if (s === undefined || s.phase === "done") return null;
  return {
    kind: "retire",
    started_at: new Date(s.started_at).toISOString(),
    remaining: {
      phase: s.phase,
      children_moved: s.children,
      items_handed: s.handed,
    },
  };
}

/**
 * One page of hand-back: the agent's next open items (≤ RETIRE_PAGE) from its Inbox, each handed to
 * `to` in its Repo DO. An item whose repository is gone or refuses is counted as seen and passed;
 * the alarm doesn't stall on it. Returns the page's results and the next cursor (null: done).
 */
export async function handPage(
  env: Env,
  agent: { login: string },
  s: RetireState,
): Promise<{
  handed: number;
  unreached: number;
  full: number;
  seen: number;
  next: number | null;
}> {
  if (s.to === null || s.toSubject === undefined)
    return { handed: 0, unreached: 0, full: 0, seen: 0, next: null };
  const to = s.toSubject;
  const after = Number(s.after);
  const items: OpenWork[] = await inboxStub(env, agent.login).openWork(
    agent.login,
    Number.isNaN(after) ? 0 : after,
    RETIRE_PAGE + 1,
  );
  const page = items.slice(0, RETIRE_PAGE);
  let handed = 0;
  let unreached = 0;
  let full = 0;
  for (const it of page) {
    const rn = parseRepo(it.repo.full_name);
    if (rn === undefined) continue;
    const actor = {
      repo: rn.handle,
      name: s.by.login,
      kind: kindOf(s.by.type),
      ...(s.by.id !== null ? { id: s.by.id } : {}),
    };
    try {
      const r = await repoStub(env, rn.full).handBack(
        actor,
        it.number,
        { login: agent.login, kind: "agent" },
        to,
      );
      const v = "ok" in r ? r.ok : undefined;
      if (v === undefined)
        console.error(
          `retire ${agent.login}: ${it.repo.full_name}#${it.number}: ${"error" in r ? r.error : "?"}`,
        );
      else if (v.unreached) unreached++;
      else if (v.full) full++;
      else if (v.assigned || v.reviewer || v.authored || v.autoMerge) handed++;
    } catch (e) {
      console.error(
        `retire ${agent.login}: ${it.repo.full_name}#${it.number}: ${(e as Error).message}`,
      );
    }
  }
  const last = page.at(-1);
  return {
    handed,
    unreached,
    full,
    seen: page.length,
    next: items.length > RETIRE_PAGE && last !== undefined ? last.id : null,
  };
}

/** The notice the creator gets when the hand-back finishes (one thread, by its event id). */
export function retireNotice(login: string, s: RetireState): string {
  const work =
    s.handed === 1 ? "1 open item was" : `${s.handed} open items were`;
  // No names: they're repositories the creator can't see.
  const unreached = s.unreached;
  const left =
    unreached > 0
      ? `; ${unreached === 1 ? "1 item in a repository you can't reach was" : `${unreached} items in repositories you can't reach were`} left unassigned`
      : "";
  const crowded =
    s.full > 0
      ? `; ${s.full === 1 ? "1 item already had 10 assignees, so you weren't added to it" : `${s.full} items already had 10 assignees, so you weren't added to them`}`
      : "";
  const kids =
    s.children > 0
      ? `; ${s.children === 1 ? "1 agent it made reports" : `${s.children} agents it made report`} to you now`
      : "";
  return `${login} was retired: ${work} handed to you${left}${crowded}${kids}`;
}

/** A page of an account's own agents, from its own list (Account.childPage): logins, and the cursor for more; null while its list from before V2-2 is still filling. */
export type ChildPage = (
  after: string,
) => Promise<{ logins: string[]; next: string | null } | null>;

/**
 * One page of children moving up: the retired agent's own agents (≤ RETIRE_PAGE) each get `to` as
 * creator and [to, …to's chain] as chain (Account.reparent; their own agents follow on their
 * alarms), then the directory and the owner's list say so. D1 1 + ≤ RETIRE_PAGE Account +
 * Registry 1 + the owner's Account 1. Revoked children move too, so the creator can restore them.
 */
export async function moveChildren(
  env: Env,
  agent: AccountInfo,
  s: RetireState,
  childPage: ChildPage,
): Promise<{ moved: number; logins: string[]; next: string | null }> {
  if (s.to === null) return { moved: 0, logins: [], next: null };
  const page = await childPage(String(s.after));
  if (page === null) return { moved: 0, logins: [], next: String(s.after) };
  const { logins, next } = page;
  if (logins.length === 0) return { moved: 0, logins: [], next: null };
  // The retired agent's chain is [to, …to's chain]: its creator's chain is the rest.
  const toChain = agent.chain[0]?.id === s.to.id ? agent.chain.slice(1) : [];
  const moved = (
    await Promise.all(
      logins.map((l) => accountStubByLogin(env, l).reparent(s.to!, toChain)),
    )
  ).filter(Boolean).length;
  await registryWrite(env, (r) => r.setCreator(logins, s.to!.id));
  if (agent.owner !== null)
    await ownerStub(env, agent.owner, agent.ownerId).setAgentsCreator(
      logins,
      s.to.login,
    );
  return { moved, logins, next };
}

/**
 * One page of `parent`'s own agents taking its re-stored chain: each one's chain becomes
 * [parent, …parent's chain], and its own agents follow on its alarm, down the tree a page at a
 * time. D1 1 + ≤ RETIRE_PAGE Account. Returns the next cursor (null: done).
 */
export async function rechainPage(
  env: Env,
  parent: AccountInfo,
  after: string,
  childPage: ChildPage,
): Promise<string | null> {
  const page = await childPage(after);
  if (page === null) return after;
  const { logins, next } = page;
  const chain: ChainLink[] = [
    { id: parent.id, login: parent.login, type: "Bot" },
    ...parent.chain,
  ];
  await Promise.all(
    logins.map((l) => accountStubByLogin(env, l).restoreChain(chain)),
  );
  return next;
}
