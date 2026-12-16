// A repository's saved keys on its Repo object, with the viewer's seal: the list, one key, and what
// people do with them. Repo decides who may (secrets:write; a person signed in, to give or change one).
// Nothing here ever holds a key but the body of the call that saves it.
//
// Bounds, in subrequests: keysList 4 (the keys, whether there are workflow secrets, the asks, the names);
// keyPage 2 (the key, the names), and with the agents it can be given to 1 more (the Tenant's people);
// keyPushers 2 (the Tenant's people, the agents' names);
// saveKey, changeKey, removeKey, takeKey, giveWorkflows, takeWorkflows, giveMirror and takeMirror 1; giveKey 2 (the directory's agent, then Repo); keyUses 2
// (the record, then the agents' names); keyAsks 2 (the asks, then the agents' names); answerAsk and
// declineAsk 1.
import {
  agentsByLogins,
  isAgentId,
  namedByIds,
  type Named,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CiClient from "@githost/repo/ci-client";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-repo-client";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

type Access = Parameters<typeof KeysClient.list>[0];

async function onRepo<T>(
  s: Services,
  what: string,
  f: (access: Access) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** An agent that may use a key, named. */
export interface KeyUser {
  readonly agentId: number;
  /** `owner/name`; undefined when the directory has it no more. */
  readonly login: string | undefined;
  /** Who it got the key from: a person, or the agent that passed it on. */
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  /** The last moment it may; null: until it's taken away. */
  readonly until: number | null;
  readonly mayPassOn: boolean;
  /** When it last sent a request with the key; null if never (the list doesn't say, so null there). */
  readonly lastUsedAt: number | null;
}

export interface KeyRow {
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly hosts: readonly string[];
  readonly users: readonly KeyUser[];
  readonly userCount: number;
  /** Whether the repository's workflows may use it. */
  readonly workflows: boolean;
  /** Whether the repository's mirror pushes with it. */
  readonly mirror: boolean;
  /** When anyone last sent a request with it; null: never. */
  readonly lastUsedAt: number | null;
}

export interface KeyList {
  readonly keys: readonly KeyRow[];
  /** Whether workflows here have secrets, which these pages don't list. */
  readonly workflowSecrets: boolean;
  /** False on an instance that can't keep keys: there's nothing to offer but to say so. */
  readonly canSave: boolean;
  /** Agents' asks for keys they lack, latest first. */
  readonly asks: readonly KeyAsk[];
}

const loginOf = (n: Named, id: number): string | undefined =>
  isAgentId(id) ? n.agents.get(id)?.login : n.accounts.get(id)?.login;

const userOf = (s: Services, n: Named, u: Keys.UserView): KeyUser => ({
  agentId: u.agentId,
  login: loginOf(n, u.agentId),
  from: loginOf(n, u.fromId ?? u.givenBy),
  fromViewer: u.fromId === null && u.givenBy === s.viewerId,
  until: u.until,
  mayPassOn: u.mayPassOn,
  lastUsedAt: u.lastUsedAt,
});

const userIds = (u: Keys.UserView): number[] => [
  u.agentId,
  u.fromId ?? u.givenBy,
];

async function names(s: Services, ids: readonly number[]): Promise<Named> {
  if (ids.length > 0) s.budget.spend("directory names by id");
  return namedByIds(await s.directory(), ids);
}

export async function keysList(s: Services, r: FoundRepo): Promise<KeyList> {
  const [answer, secrets, asked] = await Promise.all([
    onRepo(s, "repo keys", (a) => KeysClient.list(a, r.repoId)),
    onRepo(s, "repo workflow secrets", (a) =>
      CiClient.listSecrets(a, r.repoId, 1, 0),
    ),
    onRepo(s, "repo key asks", (a) => KeysClient.asks(a, r.repoId)),
  ]);
  const n = await names(s, [
    ...answer.keys.flatMap((k) => k.users.flatMap(userIds)),
    ...asked.asks.map((x) => x.agentId),
  ]);
  return {
    keys: answer.keys.map((k) => ({
      number: k.number,
      name: k.name,
      about: k.about,
      hosts: k.where.hosts,
      users: k.users.map((u) => userOf(s, n, u)),
      userCount: k.userCount,
      workflows: k.workflows !== null,
      mirror: k.mirror !== null,
      lastUsedAt: k.lastUsedAt,
    })),
    workflowSecrets: secrets.totalCount > 0,
    canSave: answer.canSave,
    asks: asked.asks
      .map((x) => askOf(n, x))
      .toSorted((x, y) => y.askedAt - x.askedAt),
  };
}

/** The number of the key called `name`, for a link to it; undefined when there's none. */
export async function keyNumbered(
  s: Services,
  r: FoundRepo,
  name: string,
): Promise<number | undefined> {
  const a = await onRepo(s, "repo keys", (access) =>
    KeysClient.list(access, r.repoId),
  );
  return a.keys.find((k) => k.name === name.toUpperCase())?.number;
}

/** Who did something to a key, and when. */
export interface KeyAct {
  readonly by: string | undefined;
  readonly byViewer: boolean;
  readonly at: number;
}

/** The repository's workflows' use of a key: who gave it, until when, and when a job last used it. */
export interface KeyWorkflows {
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  readonly givenAt: number;
  /** The last moment they may; null: until it's taken away. */
  readonly until: number | null;
  readonly lastUsedAt: number | null;
}

/** The repository's mirror's use of a key: who gave it, and when its push last used it. */
export interface KeyMirror {
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  readonly givenAt: number;
  readonly lastUsedAt: number | null;
}

/** The last use of a key that ended: whose, who ended it, and when. */
export interface KeyTaken {
  readonly who: "agent" | "workflows" | "mirror";
  /** The agent's `owner/name` and id; null for the repository's workflows or its mirror. */
  readonly agent: {
    readonly id: number;
    readonly login: string | undefined;
  } | null;
  /** Who took it away; undefined for someone the directory has no more, or a transfer. */
  readonly by: string | undefined;
  readonly byViewer: boolean;
  readonly at: number;
  /** It ended when the repository changed hands, not because someone took it away. */
  readonly transferred: boolean;
}

export interface KeyPage {
  readonly number: number;
  /** What a change names, so one made from an older version isn't saved. */
  readonly version: number;
  readonly name: string;
  readonly about: string;
  readonly where: Keys.View["where"];
  readonly saved: KeyAct;
  readonly changed: KeyAct;
  readonly users: readonly KeyUser[];
  /** Given to the repository's workflows; null: no CI job may use it. */
  readonly workflows: KeyWorkflows | null;
  /** Given to the repository's mirror; null: it doesn't push with it. */
  readonly mirror: KeyMirror | null;
  /** A person saved it, or an agent: an agent's key goes only to agents below it, never workflows or the mirror. */
  readonly savedByKind: Keys.View["savedByKind"];
  /** The last use that ended; null: none has. */
  readonly taken: KeyTaken | null;
  /** When anyone last sent a request with it; null: never. */
  readonly lastUsedAt: number | null;
  /** Came back from a backup and not saved again since: it works only on the githost it was saved on. */
  readonly restored: boolean;
}

const actOf = (s: Services, n: Named, by: number, at: number): KeyAct => ({
  by: loginOf(n, by),
  byViewer: by === s.viewerId,
  at,
});

/** One key; undefined when there's none by that number (any more). */
export async function keyPage(
  s: Services,
  r: FoundRepo,
  number: number,
): Promise<KeyPage | undefined> {
  const k = await onRepo(s, "repo key", (a) =>
    KeysClient.view(a, r.repoId, { number }),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });
  if (k === undefined) return undefined;
  const n = await names(s, [
    k.savedBy,
    k.changedBy,
    ...k.users.flatMap(userIds),
    ...(k.workflows === null ? [] : [k.workflows.givenBy]),
    ...(k.mirror === null ? [] : [k.mirror.givenBy]),
    ...(k.taken === null
      ? []
      : [
          ...(k.taken.by === null ? [] : [k.taken.by]),
          ...(k.taken.who.kind === "agent" ? [k.taken.who.id] : []),
        ]),
  ]);
  return {
    number: k.number,
    version: k.version,
    name: k.name,
    about: k.about,
    where: k.where,
    saved: actOf(s, n, k.savedBy, k.savedAt),
    changed: actOf(s, n, k.changedBy, k.changedAt),
    users: k.users.map((u) => userOf(s, n, u)),
    workflows:
      k.workflows === null
        ? null
        : {
            from: loginOf(n, k.workflows.givenBy),
            fromViewer: k.workflows.givenBy === s.viewerId,
            givenAt: k.workflows.givenAt,
            until: k.workflows.until,
            lastUsedAt: k.workflows.lastUsedAt,
          },
    mirror:
      k.mirror === null
        ? null
        : {
            from: loginOf(n, k.mirror.givenBy),
            fromViewer: k.mirror.givenBy === s.viewerId,
            givenAt: k.mirror.givenAt,
            lastUsedAt: k.mirror.lastUsedAt,
          },
    savedByKind: k.savedByKind,
    taken:
      k.taken === null
        ? null
        : {
            who: k.taken.who.kind,
            agent:
              k.taken.who.kind === "agent"
                ? { id: k.taken.who.id, login: loginOf(n, k.taken.who.id) }
                : null,
            by: k.taken.by === null ? undefined : loginOf(n, k.taken.by),
            byViewer: k.taken.by === s.viewerId,
            at: k.taken.at,
            transferred: k.taken.why === "repository-transferred",
          },
    lastUsedAt: k.lastUsedAt,
    restored: k.restored,
  };
}

/** One row of a key's record of use: who, in an hour, to which host and call, sent and refused. */
export interface KeyUse {
  /** An agent's `owner/name`, or a CI job's id; undefined for an agent the directory has no more. */
  readonly by:
    | { readonly kind: "agent"; readonly login: string | undefined }
    | { readonly kind: "job"; readonly id: number };
  /** A job's workflow run; null for an agent's use, or a run that's gone. */
  readonly run: Keys.UsedRun | null;
  readonly hour: number;
  readonly host: string;
  /** The place's name for the call, or the method alone: never the path. */
  readonly call: string;
  readonly sent: number;
  readonly refused: number;
  readonly lastAt: number;
  /** The last refusal's reason, as the agent was told it. */
  readonly why: string | null;
}

/** A page of a key's record of use, latest first, and where the next starts (null at the end). */
export interface KeyUses {
  readonly uses: readonly KeyUse[];
  readonly after: string | null;
}

/** Who used key `number` and when (2: the record, then the agents' names). */
export async function keyUses(
  s: Services,
  r: FoundRepo,
  number: number,
  after: string | null,
): Promise<KeyUses> {
  const a = await onRepo(s, "repo key uses", (access) =>
    KeysClient.used(access, r.repoId, { number }, after),
  );
  const n = await names(
    s,
    a.uses.filter((u) => u.by.kind === "agent").map((u) => u.by.id),
  );
  return {
    uses: a.uses.map((u) => ({
      by:
        u.by.kind === "agent"
          ? { kind: "agent", login: loginOf(n, u.by.id) }
          : { kind: "job", id: u.by.id },
      run: u.run,
      hour: u.hour,
      host: u.host,
      call: u.call,
      sent: u.sent,
      refused: u.refused,
      lastAt: u.lastAt,
      why: u.why,
    })),
    after: a.after,
  };
}

const PUSH_ROLES: ReadonlySet<string> = new Set(["write", "maintain", "admin"]);

/**
 * How many people and agents can push here, by any route (role, team, grant), so whoever lets workflows
 * use a key knows who that reaches; null when the Tenant's one page doesn't hold them all, rather than a
 * guess (2: the Tenant's people, then the agents' names, to leave out retired and revoked ones).
 */
export async function keyPushers(
  s: Services,
  r: FoundRepo,
): Promise<{ readonly people: number; readonly agents: number } | null> {
  const e = await s.env();
  const a = await s.withSeal((on) => {
    s.budget.spend("tenant people");
    return Tenant.people(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: r.view.repo.tenantId },
      { repoId: r.repoId, affiliation: "all", after: null, limit: 100 },
    );
  });
  // Past one page, or a page trimmed to what this viewer may see, the count would be short: none
  // rather than too few, since it's what someone consents on (rev-authority).
  if (a.next !== null || a.trimmed) return null;
  const shut = new Set(a.shutOut.map((x) => x.accountId));
  // An agent acts with at most its maker's role here: limitedBy is that cap, or null for none.
  const pushes = a.people.filter(
    (p) =>
      !shut.has(p.accountId) &&
      p.role !== null &&
      PUSH_ROLES.has(p.role) &&
      (p.limitedBy === null ||
        (p.limitedBy.role !== null && PUSH_ROLES.has(p.limitedBy.role))),
  );
  const agentIds = pushes.map((p) => p.accountId).filter((id) => isAgentId(id));
  const n = await names(s, agentIds);
  const agents = agentIds.filter((id) => {
    const agent = n.agents.get(id);
    return (
      agent !== undefined && agent.retiredAt === undefined && !agent.revoked
    );
  }).length;
  return { people: pushes.length - agentIds.length, agents };
}

/** The agents with a role here, by login, and whether the Tenant's one page left some out. */
export async function keyAgents(
  s: Services,
  r: FoundRepo,
): Promise<{ readonly logins: readonly string[]; readonly more: boolean }> {
  const e = await s.env();
  const a = await s.withSeal((on) => {
    s.budget.spend("tenant people");
    return Tenant.people(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: r.view.repo.tenantId },
      { repoId: r.repoId, affiliation: "all", after: null, limit: 100 },
    );
  });
  const agents = a.people.filter(
    (p) => isAgentId(p.accountId) && p.limitedBy?.role !== null,
  );
  const n = await names(
    s,
    agents.map((p) => p.accountId),
  );
  return {
    logins: agents
      .flatMap((p) => {
        const agent = n.agents.get(p.accountId);
        return agent === undefined ||
          agent.retiredAt !== undefined ||
          agent.revoked
          ? []
          : [agent.login];
      })
      .toSorted(),
    more: a.next !== null,
  };
}

export const saveKey = (
  s: Services,
  r: FoundRepo,
  body: KeysClient.Save,
): Promise<Keys.View> =>
  onRepo(s, "repo save key", (a) => KeysClient.save(a, r.repoId, body));

/** Let the repository's workflows use the key `name`, until a time or until it's taken away (1). */
export const giveWorkflows = (
  s: Services,
  r: FoundRepo,
  name: string,
  until: number | null,
): Promise<Keys.View> =>
  onRepo(s, "repo give key to workflows", (a) =>
    KeysClient.giveWorkflowsNamed(a, r.repoId, name, { until }),
  );

/** Let the repository's mirror push with the key `name` (1). */
export const giveMirror = (
  s: Services,
  r: FoundRepo,
  name: string,
): Promise<Keys.View> =>
  onRepo(s, "repo give key to mirror", (a) =>
    KeysClient.giveMirrorNamed(a, r.repoId, name),
  );

/** Take the mirror's use of the key `name` away: its next push doesn't start, and the mirror stops (1). */
export const takeMirror = (
  s: Services,
  r: FoundRepo,
  name: string,
): Promise<void> =>
  gone(
    onRepo(s, "repo take key from mirror", (a) =>
      KeysClient.takeMirrorNamed(a, r.repoId, name),
    ),
  );

/** Take the workflows' use of the key `name` away; a running job's next use fails (1). */
export const takeWorkflows = (
  s: Services,
  r: FoundRepo,
  name: string,
): Promise<void> =>
  gone(
    onRepo(s, "repo take key from workflows", (a) =>
      KeysClient.takeWorkflowsNamed(a, r.repoId, name),
    ),
  );

export const changeKey = (
  s: Services,
  r: FoundRepo,
  number: number,
  body: KeysClient.Change,
): Promise<Keys.View> =>
  onRepo(s, "repo change key", (a) =>
    KeysClient.change(a, r.repoId, { number }, body),
  );

/** Lets the agent `login` use the key; a 422 when there's no agent by that name. */
export async function giveKey(
  s: Services,
  r: FoundRepo,
  number: number,
  login: string,
  until: number | null,
): Promise<number> {
  s.budget.spend("directory agent by login");
  const agent = (await agentsByLogins(await s.directory(), [login])).get(
    login.toLowerCase(),
  );
  if (agent === undefined)
    throw new HttpError({
      status: 422,
      type: "no-agent",
      message: `There's no agent called ${login}`,
    });
  await onRepo(s, "repo give key", (a) =>
    KeysClient.give(a, r.repoId, { number }, agent.id, {
      ownerId: agent.ownerId,
      until,
    }),
  );
  return agent.id;
}

/** `f`, where a 404 is what was asked for already done: the key or the use is gone. */
async function gone(f: Promise<void>): Promise<void> {
  try {
    await f;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 404) throw e;
  }
}

export const takeKey = (
  s: Services,
  r: FoundRepo,
  number: number,
  agentId: number,
): Promise<void> =>
  gone(
    onRepo(s, "repo take key", (a) =>
      KeysClient.takeAway(a, r.repoId, { number }, agentId),
    ),
  );

export const removeKey = (
  s: Services,
  r: FoundRepo,
  number: number,
): Promise<void> =>
  gone(
    onRepo(s, "repo remove key", (a) =>
      KeysClient.remove(a, r.repoId, { number }),
    ),
  );

/** An agent's ask for a key it lacks, as a person answers it. */
export interface KeyAsk {
  readonly id: number;
  /** `owner/name`; undefined when the directory has it no more. */
  readonly agent: string | undefined;
  readonly name: string;
  /** Where the agent would have it go: its suggestion, never what's saved. */
  readonly place: KeyPlace.Place;
  /** Why, in the agent's words. */
  readonly why: string;
  readonly askedAt: number;
  /** The service githost knows by this name, and the hosts its keys go to; null for a name it doesn't know. */
  readonly usual: {
    readonly service: string;
    readonly hosts: readonly string[];
  } | null;
  /** Every asked host is one of the usual ones, compared whole. */
  readonly usualHosts: boolean;
}

/** The asks waiting here, latest first, their agents named (2: the asks, then the names). */
export async function keyAsks(
  s: Services,
  r: FoundRepo,
): Promise<readonly KeyAsk[]> {
  const a = await onRepo(s, "repo key asks", (access) =>
    KeysClient.asks(access, r.repoId),
  );
  const n = await names(
    s,
    a.asks.map((x) => x.agentId),
  );
  return a.asks
    .map((x) => askOf(n, x))
    .toSorted((x, y) => y.askedAt - x.askedAt);
}

const askOf = (n: Named, x: Keys.AskView): KeyAsk => ({
  id: x.id,
  agent: loginOf(n, x.agentId),
  name: x.name,
  place: x.place,
  why: x.why,
  askedAt: x.askedAt,
  usual: x.usual,
  usualHosts: x.usualHosts,
});

/**
 * Give the agent what it asked for: with `value`, a key of that name saved at `where` (the person's,
 * never the ask's) in the same write; without, the one saved already (1).
 */
export const answerAsk = (
  s: Services,
  r: FoundRepo,
  id: number,
  body: {
    readonly value: string | null;
    readonly where: KeyPlace.Place | null;
    readonly until: number | null;
    /** The person saw that the key looks like another service's and sends it there anyway. */
    readonly sure?: boolean;
  },
): Promise<Keys.View> =>
  onRepo(s, "repo answer ask", (a) => KeysClient.answer(a, r.repoId, id, body));

/** Decline the ask: the agent hears no (1). A 404 is an ask gone already. */
export const declineAsk = (
  s: Services,
  r: FoundRepo,
  id: number,
): Promise<void> =>
  gone(
    onRepo(s, "repo decline ask", (a) => KeysClient.decline(a, r.repoId, id)),
  );
