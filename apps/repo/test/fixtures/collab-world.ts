// A harness for collab's aspects (issues, pulls) over real DO SQL: each case borrows a fresh
// RepoDomain's storage (never constructed), applies the migrations collab's aspects and their shell
// neighbors need (queue, events, issues, pulls, merge, merge queue, decisions, protection, ci, refs, …),
// and builds a Context around the repository fixture. Ops take the route's can() answer as
// Issues.Acting, so no claims or ports are exercised here.
import * as ActsSql from "../../src/acts/acts-sql.ts";
import type * as Acts from "../../src/acts/acts.ts";
import { actOf } from "./acts.ts";
import * as ObjectsSql from "../../src/objects/objects-sql.ts";
import * as PushHooksSql from "../../src/pushhooks/pushhooks-sql.ts";
import { runInDurableObject } from "cloudflare:test";
import * as ForksSql from "../../src/forks/forks-sql.ts";
import { unusedForks } from "./forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as AuditSql from "@githost/lib/audit-sql";
import * as QueueSql from "@githost/lib/queue-sql";
import * as WebhooksSql from "../../src/webhooks/webhooks-sql.ts";
import * as EventsSql from "../../src/events/events-sql.ts";
import * as RecordSql from "../../src/record/record-sql.ts";
import type * as Issues from "../../src/issues/issues.ts";
import * as SaidSql from "../../src/said/said-sql.ts";
import * as IssuesSql from "../../src/issues/issues-sql.ts";
import * as ProjectItemsSql from "../../src/project-items/project-items-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import * as MirrorSql from "../../src/mirror/mirror-sql.ts";
import * as SecretScanningSql from "../../src/secret-scanning/secret-scanning-sql.ts";
import * as RetentionSql from "../../src/retention/retention-sql.ts";
import * as StoredSql from "../../src/stored/stored-sql.ts";
import * as PullsSql from "../../src/pulls/pulls-sql.ts";
import * as CiSql from "../../src/ci/ci-sql.ts";
import * as DecisionsSql from "../../src/decisions/decisions-sql.ts";
import * as MergeSql from "../../src/merge/merge-sql.ts";
import * as MergeQueueSql from "../../src/merge-queue/merge-queue-sql.ts";
import * as PacksSql from "../../src/packs/packs-sql.ts";
import * as ProtectionSql from "../../src/protection/protection-sql.ts";
import * as RefsSql from "../../src/refs/refs-sql.ts";
import * as ReplicationSql from "../../src/replication/replication-sql.ts";
import * as RepoSql from "../../src/repo/repo-sql.ts";
import * as WikiSql from "../../src/wiki/wiki-sql.ts";
import * as DefaultChecksSql from "../../src/default-checks/default-checks-sql.ts";
import * as OverlapSql from "../../src/overlap/overlap-sql.ts";
import * as OverlapsSql from "../../src/overlaps/overlaps-sql.ts";
import * as SubscriptionsSql from "../../src/subscriptions/subscriptions-sql.ts";
import * as WatchesSql from "../../src/watches/watches-sql.ts";
import type { Role } from "../../src/repo/actions.ts";
import type { RepoDomain } from "../../src/repo/repo-domain.ts";
import type * as Repo from "../../src/repo/repo.ts";
import { repo } from "./repo-values.ts";
import { noEngine } from "./engine-fake.ts";
import { NO_JOBS } from "./jobs-fake.ts";
import { NO_PLANNER } from "./planner-fake.ts";
import { NO_BEACON } from "./beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./webhooks-fake.ts";
import { recorded } from "../../src/repo/acting.ts";

const T0 = Date.UTC(2026, 11, 14, 12);
const OWNER = 11;
const PERSON = 22;
const AGENT = 44;
const OTHER = 33;

/** Someone acting with `role`. */
function acting(
  accountId: number,
  role: Role | null,
  ownerId: number | null = null,
): Issues.Acting {
  return recorded({
    actor: { accountId, ownerId },
    role,
    relation:
      role === "admin" ? "owner" : role === null ? "none" : "collaborator",
    act: actOf(accountId, ownerId, { role }),
  });
}

/** `acting`, its act changed. */
const withAct = (
  acting: Issues.Acting,
  over: Partial<Acts.Def>,
): Issues.Acting => ({ ...acting, act: { ...acting.act, ...over } });

/** `acting`, its credential held to the branches every one of `refs` matches. */
const onBranches = (
  acting: Issues.Acting,
  refs: Acts.Credential["refs"],
): Issues.Acting =>
  withAct(acting, { credential: { ...acting.act.credential, refs } });

const ports: Repo.Ports = {
  beacon: NO_BEACON,
  crossRefs: NO_CROSS_REFS,
  projectFacts: NO_PROJECTS,
  webhooks: NO_WEBHOOKS,
  forks: unusedForks,
  jobs: NO_JOBS,
  planner: NO_PLANNER,
  tenant: {
    role: () => Promise.reject(new Error("collab ops never ask the Tenant")),
    roles: () => Promise.reject(new Error("no roles batch here")),
    grant: () => Promise.reject(new Error("no grant reads here")),
    reserve: () => Promise.reject(new Error("collab ops never reserve")),
    chargeCi: () => Promise.resolve(),
    places: () => Promise.reject(new Error("no places here")),
    admitCi: () => Promise.resolve({ ok: true as const }),
    settle: () => Promise.reject(new Error("collab ops never settle")),
    usage: () =>
      Promise.resolve({
        limits: { unlimited: true as const, plan: "none" },
        usage: {
          storageBytes: 0,
          reservedBytes: 0,
          repoCount: 0,
          ciSeconds: 0,
          period: "",
          engineSeconds: 0,
        },
        warnings: [],
      }),
    teamIds: () => Promise.resolve([]),
    expandTeams: () => Promise.resolve({ members: [], next: null }),
    approvers: () => Promise.resolve([]),
    owns: async () => false,
    issueTypes: async () => [],
    deliver: () => Promise.reject(new Error("collab ops never deliver")),
    removeStatus: () => Promise.resolve(),
    audit: () => Promise.resolve(),
    unlist: () => Promise.reject(new Error("collab ops never unlist")),
  },
  engine: noEngine,
  inbox: {
    deliver: () => Promise.reject(new Error("collab ops never deliver")),
  },
  directory: {
    claimWiki: () => Promise.reject(new Error("unused")),
    settle: () => Promise.reject(new Error("unused")),
    wikiOf: async () => null,
    markDeleted: () => Promise.reject(new Error("unused")),
    restore: () => Promise.reject(new Error("unused")),
    release: () => Promise.reject(new Error("unused")),
    placeholders: () => Promise.resolve(new Map()),
    codeOwners: () => Promise.resolve({ owner: null, ids: new Map() }),
    logins: async () => new Map(),
    move: () => Promise.reject(new Error("unused")),
    ended: () => Promise.resolve(new Set()),
    siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
    askHearers: () => Promise.resolve({ owner: null, saver: null, people: [] }),
    takenNames: () => Promise.reject(new Error("unused")),
    ids: () => Promise.reject(new Error("unused")),
    rename: () => Promise.resolve("renamed" as const),
  },
};

let next = 0;

/** Run `fn` with a ContextAccess over a fresh object's SQL, with collab's tables. */
async function withCollab<T>(
  fn: (access: Repo.ContextAccess) => T,
): Promise<T> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "collab-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  return runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, [
        ...QueueSql.migrations,
        ...AuditSql.migrations,
        // As RepoDomain orders them: later aspects' migrations read it.
        ...ActsSql.migrations,
        ...EventsSql.migrations,
        ...WebhooksSql.migrations,
        ...IssuesSql.migrations,
        ...ProjectItemsSql.migrations,
        ...PullsSql.migrations,
        ...StoredSql.migrations,
        ...RefsSql.migrations,
        ...RepoSql.migrations,
        ...WikiSql.migrations,
        ...ReplicationSql.migrations,
        ...CiSql.migrations,
        ...MergeSql.migrations,
        ...MergeQueueSql.migrations,
        ...DecisionsSql.migrations,
        ...ProtectionSql.migrations,
        ...PacksSql.migrations,
        ...RecordSql.migrations,
        ...SaidSql.migrations,
        ...WatchesSql.migrations,
        ...SubscriptionsSql.migrations,
        ...OverlapSql.migrations,
        ...OverlapsSql.migrations,
        ...DefaultChecksSql.migrations,
        ...ForksSql.migrations,
        ...PushHooksSql.migrations,
        ...ObjectsSql.migrations,
        ...RetentionSql.migrations,
        ...MirrorSql.migrations,
        ...SecretScanningSql.migrations,
      ]);
      // The repository's row, as construction leaves it: replication reads it when collab records.
      RepoSql.insert(state.storage.sql, repo, repo.createdAt);
      const context: Repo.Context = {
        env,
        state,
        storage: state.storage,
        sql: state.storage.sql,
        entity: repo,
        activeStream: undefined,
        ports,
      };
      return fn({ context, claims: undefined, iss: undefined });
    },
  );
}

/** The HttpError `fn` throws; fails when it throws none. */
function thrown(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("expected an HttpError");
}

/** The actor queue's messages: their types and when each is due. */
function queued(
  access: Repo.ContextAccess,
): { readonly type: string; readonly scheduled: number }[] {
  return access.context.sql
    .exec<{ type: string; scheduled: number }>(
      "SELECT type, scheduled FROM actor_queue ORDER BY messageId",
    )
    .toArray();
}

/** The event types appended so far, in order. */
function eventTypes(access: Repo.ContextAccess): string[] {
  return EventsSql.selectAfter(access.context.sql, 0, 1000).map((e) => e.type);
}

export {
  T0,
  OWNER,
  PERSON,
  AGENT,
  OTHER,
  acting,
  withAct,
  onBranches,
  withCollab,
  thrown,
  eventTypes,
  queued,
};
