// Queue consumers (MODEL.md §5). Every handler runs under the same 16-subrequest counter as
// fetch (src/budget.ts), and each one's cost is fixed by construction: a bounded batch, a
// fixed number of sendBatch calls, and a capped number of DO calls.
//
// Each consumer's batch (wrangler max_batch_size, BATCHES in src/index.ts) is what one invocation
// takes whole inside its ceiling, so no message is retried for capacity: a retry means a failure
// (or a tenant catching up), and max_retries keeps that meaning.
//
//   events ──router──▶ index  ──▶ each tenant's Tenant DO (≤ TENANTS_PER_BATCH)
//                 ├──▶ ci     (ci stream's consumer)
//                 ├──▶ collab (pushes with outgoing fork PRs: src/pulls/consumer.ts)
//                 ├──▶ notify ──▶ notify-deliver ──▶ inbox, one DO call per message
//                 └──▶ hooks  ──▶ hook-deliveries ──▶ one fetch per message

import type { Env } from "../env";
import { repoStub, tenantStub } from "../env";
import type { SearchEnv } from "../search/seam";
import { indexQueue, shardOfQueue } from "./shards";
import { ACCEPTANCE_TENANT } from "../tenant";
import { INDEX_DELAY_S } from "../search/seam";
import {
  isOrgEvent,
  isRepoEvent,
  byteSize,
  MAX_BATCH_BYTES,
  MAX_BATCH_MESSAGES,
  type OrgEvent,
  type QueueBody,
  type RepoEvent,
  type StateMessage,
} from "./emit";
import type { RepoFactsChange, VisibilityChange } from "../registry";
import { registryWrite, tenantsOfLogins } from "../registry-client";

/** Queue names (wrangler.jsonc). */
export const Q = {
  events: "githost-events",
  index: "githost-index",
  ci: "githost-ci",
  collab: "githost-collab",
  notify: "githost-notify",
  notifyDeliver: "githost-notify-deliver",
  hooks: "githost-hooks",
  hookDeliveries: "githost-hook-deliveries",
  /** register.ts's `pushed` reactions (pushhooks/consumer.ts). */
  pushed: "githost-pushed",
  search: "githost-search",
  dead: "githost-dead",
  /** notify's wake (events/wake.ts), consumed by the runner's (runners/wake-consumer.ts). */
  wake: "githost-wake",
} as const;

/** The downstream queues the router produces to (search's lives in its SearchEnv). */
type Binding =
  | "INDEX_QUEUE"
  | "CI_QUEUE"
  | "COLLAB_QUEUE"
  | "NOTIFY_QUEUE"
  | "HOOKS_QUEUE"
  | "PUSHED_QUEUE"
  | "SEARCH_INDEX";

/** A route's queue producer binding, when this deployment has it: the index's of the router's own shard (events/shards.ts). */
function queueOf(
  env: SearchEnv,
  b: Binding,
  shard: number,
): Queue<QueueBody> | undefined {
  return b === "INDEX_QUEUE" ? indexQueue(env, shard) : env[b];
}

type Route = {
  binding: Binding;
  wants: (b: QueueBody) => boolean;
  delaySeconds?: number | undefined;
};

/** The push payload's fields routing reads (GitHub's push webhook, plus our default_branch and outgoing_pulls). */
type PushPayload = {
  ref: string;
  created: boolean;
  deleted: boolean;
  /** The repository's default branch when pushed (null for one without). */
  default_branch?: string | null | undefined;
  outgoing_pulls?: unknown[] | undefined;
};

/** A push that moves the repository's default branch (not its creation or deletion). */
const movesDefault = (p: PushPayload): boolean =>
  !p.deleted &&
  typeof p.default_branch === "string" &&
  p.ref === `refs/heads/${p.default_branch}`;

export function collabWants(b: QueueBody): boolean {
  if (!isRepoEvent(b)) return false;
  if (b.type === "push") {
    const p = b.payload as PushPayload;
    if ((p.outgoing_pulls?.length ?? 0) > 0) return true;
    return !p.created && movesDefault(p);
  }
  // A pull request's head (or its being reopened) is new: its code owners (pulls/owners.ts).
  if (b.type === "pull_request")
    return (
      b.action === "opened" ||
      b.action === "synchronize" ||
      b.action === "reopened"
    );
  if (b.type === "repository" && b.action === "deleted") {
    const l = (
      b.payload as {
        fork_links?: { outgoing_pulls?: unknown[]; incoming_forks?: unknown[] };
      }
    ).fork_links;
    return (
      (l?.outgoing_pulls?.length ?? 0) + (l?.incoming_forks?.length ?? 0) > 0
    );
  }
  if (b.type === "collab.auto_merge") return true;
  // The merge queue's steps (pulls/queue.ts): one entry each.
  if (b.type === "collab.queue") return true;
  // Mergeability checks after a base moved (pulls/mergeable.ts): a page, or one pull request.
  if (b.type === "collab.mergeable") return true;
  return (
    b.type === "collab.cross_reference_out" && b.repo.visibility === "public"
  );
}

/** Downstream queues and what each one gets (the envelope, unchanged). */
export const ROUTES: Route[] = [
  { binding: "INDEX_QUEUE", wants: () => true },
  {
    binding: "CI_QUEUE",
    wants: (b) =>
      b.type === "push" ||
      b.type === "pull_request" ||
      b.type === "merge_group",
  },
  // Collab (pulls/consumer.ts), from the envelope's data alone: pushes whose Repo DO named the
  // branch's outgoing fork pull requests; pushes that move the default branch (their commit
  // messages close and reference issues); a public repository's references to other ones.
  { binding: "COLLAB_QUEUE", wants: collabWants },
  // Notifications, and involvement snapshots for the involved people's Inbox DOs (search/involve.ts).
  {
    binding: "NOTIFY_QUEUE",
    wants: (b) =>
      isRepoEvent(b) &&
      // An event with no one to tell still carries its actor's look (events/slots.ts).
      (b.notify !== undefined || b.involved !== undefined),
  },
  // Webhooks get GitHub's types only: our dotted feed types (ref.updated, collab.*, githost.*, and
  // any old `review.*` row still in a Repo DO) stay internal.
  {
    binding: "HOOKS_QUEUE",
    wants: (b) => isRepoEvent(b) && !b.type.includes("."),
  },
  // register.ts's `pushed` reactions (pushhooks/consumer.ts): pushes whose Repo DO found a
  // `pushed` hook for the ref (a hook's own push never says so: no loops).
  {
    binding: "PUSHED_QUEUE",
    wants: (b) =>
      isRepoEvent(b) &&
      b.type === "push" &&
      (b.payload as { pushed_hooks?: unknown }).pushed_hooks === true,
  },
  // Search indexes the default branch's code and commits: pushes that move it (merges included)
  // and a created repository. Issue and pull request text needs no queue (the Repo DO's triggers
  // index it as it's written), and a deleted repository's index goes with its Repo DO. Delayed
  // INDEX_DELAY_S (search/seam.ts), so a burst coalesces into one run per repository.
  {
    binding: "SEARCH_INDEX",
    delaySeconds: INDEX_DELAY_S,
    wants: (b) => {
      if (!isRepoEvent(b)) return false;
      if (b.type === "repository") return b.action === "created";
      if (b.type !== "push") return false;
      return movesDefault(b.payload as PushPayload);
    },
  },
];

/** sendBatches the router makes per downstream queue in one invocation: ≤ ROUTE_SENDS × ROUTES subrequests. */
export const ROUTE_SENDS = 2;
/**
 * Events per router invocation in production (its max_batch_size). Any ROUTER_BATCH messages of
 * ≤ MAX_MESSAGE fit ROUTE_SENDS sendBatches for every route (any two fit one), so none is retried.
 */
export const ROUTER_BATCH = 4;

/** A downstream queue's sendBatches as the router fills them: ≤ 100 messages and ≤ MAX_BATCH_BYTES each, in order. */
class Sends {
  readonly parts: QueueBody[][] = [];
  private bytes = 0;
  /** Whether `n` more bytes would open another sendBatch. */
  opens(n: number): boolean {
    const last = this.parts.at(-1);
    return (
      last === undefined ||
      last.length >= MAX_BATCH_MESSAGES ||
      this.bytes + n > MAX_BATCH_BYTES
    );
  }
  add(b: QueueBody, n: number): void {
    const last = this.parts.at(-1);
    if (last === undefined || this.opens(n)) {
      this.parts.push([b]);
      this.bytes = n;
    } else {
      last.push(b);
      this.bytes += n;
    }
  }
}

/**
 * `events`: each downstream queue gets the batch's messages it wants, in at most ROUTE_SENDS
 * sendBatches. The router takes the longest prefix that fits them for every route and retries the
 * rest: never for production's batches (ROUTER_BATCH), and locally, where batches are larger
 * (wrangler.jsonc), only past what fits. Shard i's router sends to shard i's index: a tenant's
 * events go through one pair (events/shards.ts).
 */
export async function router(
  batch: MessageBatch<QueueBody>,
  env: SearchEnv,
): Promise<void> {
  const shard = shardOfQueue(batch.queue);
  const routes = ROUTES.flatMap((r) => {
    const q = queueOf(env, r.binding, shard);
    return q === undefined ? [] : [{ r, q, sends: new Sends() }];
  });
  // Org events (membership, teams, base role) are the index's alone.
  const wants = (r: Route, b: QueueBody) =>
    (r.binding === "INDEX_QUEUE" || !isOrgEvent(b)) && r.wants(b);
  let taken = 0;
  for (const m of batch.messages) {
    const n = byteSize(m.body);
    const to = routes.filter((x) => wants(x.r, m.body));
    if (to.some((x) => x.sends.opens(n) && x.sends.parts.length >= ROUTE_SENDS))
      break;
    for (const x of to) x.sends.add(m.body, n);
    taken++;
  }
  for (const m of batch.messages.slice(taken)) m.retry({ delaySeconds: 1 });
  for (const { r, q, sends } of routes)
    for (const part of sends.parts)
      await q.sendBatch(
        part.map((body) => ({ body, contentType: "json" as const })),
        r.delaySeconds !== undefined
          ? { delaySeconds: r.delaySeconds }
          : undefined,
      );
}

/** Index messages per invocation (its max_batch_size): 6 refetched + 1 directory query + 7 Tenant ingests + 1 Registry write = 15 subrequests. */
export const INDEX_BATCH = 6;
/** How many truncated payloads one invocation fetches back from Repo DOs: every message of a batch. */
export const REFETCH = INDEX_BATCH;
/** How many tenants one invocation writes (one Tenant DO call each): each message's own, and the built-in org for a site administrator's account event. Past it (a batch larger than configured), messages come back. */
export const TENANTS_PER_BATCH = INDEX_BATCH + 1;

/** The account a message's tenant is found by when it doesn't carry one: a repository's owner, or the organization (account) itself. */
const ownerLogin = (b: QueueBody): string =>
  (isOrgEvent(b)
    ? b.organization.login
    : (() => {
        const full = b.repo.full_name;
        return full.includes("/")
          ? full.slice(0, full.indexOf("/"))
          : "acceptance";
      })()
  ).toLowerCase();
const carried = (b: QueueBody): number | undefined =>
  isOrgEvent(b) ? b.organization.tenant : b.repo.tenant;

/**
 * Logins a message may give a role to (grants, membership, a site admin's account), lowercased:
 * the tenant needs their home tenants to feed their views (src/tenant.ts).
 */
export function grantees(b: QueueBody): string[] {
  if (b.type === "githost.state") return [];
  const p = (b as RepoEvent | OrgEvent).payload as {
    collaborators?: { login: string }[] | undefined;
    member?: { login: string } | undefined;
    membership?: { user: { login: string } } | undefined;
    account?: { login: string } | undefined;
    site_admin?: boolean | undefined;
  };
  const out: (string | undefined)[] = [];
  if (b.type === "repository" && b.action === "created")
    out.push(...(p.collaborators ?? []).map((c) => c.login));
  else if (b.type === "member" || b.type === "membership")
    out.push(p.member?.login);
  else if (b.type === "organization") out.push(p.membership?.user.login);
  else if (b.type === "account" && p.site_admin === true)
    out.push(p.account?.login);
  return out
    .filter((l): l is string => l !== undefined)
    .map((l) => l.toLowerCase());
}

/** An account event of a site administrator: the built-in org's tenant gets it too (site admins administer its repositories). */
const siteAdminEvent = (b: QueueBody) =>
  isOrgEvent(b) &&
  b.type === "account" &&
  (b.payload as { site_admin?: boolean | undefined }).site_admin === true;

/**
 * `index`: payloads the queue left out come back from their Repo DO; then each message goes to its
 * tenant's DO (program reads.md "Tenants"). A batch of INDEX_BATCH needs at most TENANTS_PER_BATCH
 * tenants; past that (a batch larger than configured) the rest come back. A message without a tenant (from a DO older than tenants) gets its owner's from
 * the directory, one D1 query for the batch; one whose owner isn't there (an account gone) has no
 * tenant to keep it, and only the Registry's copies below may still need it.
 */
export async function indexConsumer(
  batch: MessageBatch<QueueBody>,
  env: Env,
): Promise<void> {
  const fetched: { m: Message<QueueBody>; b: QueueBody }[] = [];
  let refetched = 0;
  for (const m of batch.messages) {
    const b = m.body;
    if (
      isRepoEvent(b) &&
      (b.payload as { truncated?: boolean | undefined }).truncated === true
    ) {
      if (refetched >= REFETCH) {
        m.retry({ delaySeconds: 1 });
        continue;
      }
      refetched++;
      const full = await repoStub(env, b.repo.full_name).event(b.seq);
      if (full !== undefined) {
        fetched.push({ m, b: { ...b, payload: full.payload } });
        continue;
      }
    }
    fetched.push({ m, b });
  }
  // Owners of messages without a tenant, and everyone a message may give a role to: one query.
  const unknown = fetched
    .filter((x) => carried(x.b) === undefined)
    .map((x) => ownerLogin(x.b));
  const people = fetched.flatMap((x) => grantees(x.b));
  const looked =
    (unknown.length > 0 || people.length > 0
      ? await tenantsOfLogins(env.DB_ACCOUNTS, [...unknown, ...people])
      : undefined) ?? new Map<string, number>();
  const byTenant = new Map<number, QueueBody[]>();
  const ready: QueueBody[] = [];
  for (const { m, b } of fetched) {
    const t = carried(b) ?? looked.get(ownerLogin(b));
    const to =
      t === undefined
        ? []
        : siteAdminEvent(b) && t !== ACCEPTANCE_TENANT
          ? [t, ACCEPTANCE_TENANT]
          : [t];
    if (
      to.filter((x) => !byTenant.has(x)).length + byTenant.size >
      TENANTS_PER_BATCH
    ) {
      m.retry({ delaySeconds: 1 });
      continue;
    }
    for (const x of to) byTenant.set(x, [...(byTenant.get(x) ?? []), b]);
    ready.push(b);
  }
  // Each tenant learns the homes of the people its own messages name, and no one else's.
  const homesOf = (bodies: QueueBody[]) => {
    const h: Record<string, number> = {};
    for (const l of bodies.flatMap(grantees)) {
      const home = looked.get(l);
      if (home !== undefined) h[l] = home;
    }
    return h;
  };
  await Promise.all(
    [...byTenant].map(([t, bodies]) =>
      tenantStub(env, t).ingest(t, bodies, homesOf(bodies)),
    ),
  );
  // Repository search's public facts in the directory: visibility changes and the facts state
  // messages carry (the newest per repository): one call, if any.
  const vis = visibilityChanges(ready);
  const facts = factChanges(ready);
  if (vis.length > 0 || facts.length > 0)
    await registryWrite(env, (r) => r.indexFacts(facts, vis));
}

/** Repository search's facts from a batch's state messages: the newest `v` per repository id (S2). */
export function factChanges(bodies: readonly QueueBody[]): RepoFactsChange[] {
  const by = new Map<number, RepoFactsChange>();
  for (const b of bodies) {
    if (b.type !== "githost.state") continue;
    const m = b as StateMessage;
    // A DO from before ids has none: the directory can't key it.
    const id = m.repo.id;
    if (m.registry === undefined || id === undefined) continue;
    const old = by.get(id);
    if (old === undefined || old.v < m.v)
      by.set(id, { id, v: m.v, ...m.registry });
  }
  return [...by.values()];
}

/** Repositories turned public or private in a batch (`publicized`/`privatized`), by event seq. */
export function visibilityChanges(
  bodies: readonly QueueBody[],
): VisibilityChange[] {
  const out: VisibilityChange[] = [];
  for (const b of bodies)
    if (
      isRepoEvent(b) &&
      b.type === "repository" &&
      (b.action === "publicized" || b.action === "privatized") &&
      b.repo.id !== undefined
    )
      out.push({
        id: b.repo.id,
        seq: b.seq,
        public: b.action === "publicized",
      });
  return out;
}
