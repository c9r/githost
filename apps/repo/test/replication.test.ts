// Replication, piece A of the event path: what a Repo event records for the payer's Tenant, and how
// its delivery goes (acked, asked to resend, gone, failing). Each case borrows a fresh RepoDomain's
// storage with the repository's row and a Tenant port that answers as the case scripts it.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as QueueSql from "@githost/lib/queue-sql";
import * as WebhooksSql from "../src/webhooks/webhooks-sql.ts";
import * as DefaultChecksSql from "../src/default-checks/default-checks-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as ProjectItemsSql from "../src/project-items/project-items-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { facts } from "../src/replication/replication-translate.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as ReplicationSql from "../src/replication/replication-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as WikiSql from "../src/wiki/wiki-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as MirrorSql from "../src/mirror/mirror-sql.ts";
import * as SecretScanningSql from "../src/secret-scanning/secret-scanning-sql.ts";
import * as RetentionSql from "../src/retention/retention-sql.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import * as StreamOps from "../src/inbox/stream/stream-ops.ts";
import type * as Stream from "../src/inbox/stream/stream.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import { isInt, isObject, isStr } from "../src/tenant/tenant-parse.ts";
import { acting, AGENT, OWNER, PERSON, T0 } from "./fixtures/collab-world.ts";
import { repo } from "./fixtures/repo-values.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

/** One delivery either port was sent: whose (a Tenant or an Inbox), and the batch. */
interface Sent {
  readonly kind: "tenant" | "inbox";
  readonly to: number;
  readonly body: Ingest.DeliverBody | Stream.Body;
}

/** How both ports answer each delivery (acks all of it by default). */
type Answer = (body: Ingest.DeliverBody | Stream.Body) => Ingest.DeliverAnswer;

const ackAll: Answer = (b) => ({
  acked: b.events.at(-1)?.seq ?? 0,
  refused: [],
});

let next = 0;

async function withRepo<T>(
  fn: (
    access: Repo.ContextAccess,
    sent: Sent[],
    script: { answer: Answer },
  ) => Promise<T> | T,
): Promise<T> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "replication-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  return runInDurableObject(
    stub,
    async (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, [
        ...ActsSql.migrations,
        ...QueueSql.migrations,
        ...AuditSql.migrations,
        ...EventsSql.migrations,
        ...RetentionSql.migrations,
        ...MirrorSql.migrations,
        ...SecretScanningSql.migrations,
        ...WebhooksSql.migrations,
        ...IssuesSql.migrations,
        ...ProjectItemsSql.migrations,
        ...PullsSql.migrations,
        ...RefsSql.migrations,
        ...PacksSql.migrations,
        ...StoredSql.migrations,
        ...RepoSql.migrations,
        ...WikiSql.migrations,
        ...ReplicationSql.migrations,
        // Every event is offered to the default branch's workflows (ci-default-ops.ts recorded).
        ...CiSql.migrations,
        // What an issue says, and a transfer, ask whether the default branch passes.
        ...DefaultChecksSql.migrations,
        // The ref-write door reads the push-hooks registration (pushhooks-actor.ts refMoved).
        ...PushHooksSql.migrations,
      ]);
      RepoSql.insert(state.storage.sql, repo, T0);
      const sent: Sent[] = [];
      const script = { answer: ackAll };
      const context: Repo.Context = {
        env,
        state,
        storage: state.storage,
        sql: state.storage.sql,
        entity: repo,
        activeStream: undefined,
        ports: {
          beacon: NO_BEACON,
          crossRefs: NO_CROSS_REFS,
          projectFacts: NO_PROJECTS,
          webhooks: NO_WEBHOOKS,
          forks: unusedForks,
          jobs: NO_JOBS,
          planner: NO_PLANNER,
          tenant: {
            role: () => Promise.reject(new Error("unused")),
            roles: () => Promise.reject(new Error("no roles batch here")),
            grant: () => Promise.reject(new Error("no grant reads here")),
            reserve: () => Promise.reject(new Error("unused")),
            chargeCi: () => Promise.resolve(),
            places: () => Promise.reject(new Error("no places here")),
            admitCi: () => Promise.resolve({ ok: true as const }),
            settle: () => Promise.reject(new Error("unused")),
            removeStatus: () => Promise.resolve(),
            audit: () => Promise.resolve(),
            unlist: () => Promise.reject(new Error("unused")),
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
            teamIds: () => Promise.reject(new Error("unused")),
            expandTeams: () => Promise.reject(new Error("unused")),
            approvers: () => Promise.reject(new Error("unused")),
            owns: async () => false,
            issueTypes: async () => [],
            deliver: async (to, body) => {
              sent.push({ kind: "tenant", to, body });
              return script.answer(body);
            },
          },
          inbox: {
            deliver: async (to, body) => {
              sent.push({ kind: "inbox", to, body });
              return script.answer(body);
            },
          },
          directory: {
            claimWiki: () => Promise.reject(new Error("unused")),
            settle: () => Promise.reject(new Error("unused")),
            restore: async () => {},
            wikiOf: async () => null,
            markDeleted: () => Promise.reject(new Error("unused")),
            release: () => Promise.reject(new Error("unused")),
            move: () => Promise.reject(new Error("unused")),
            ended: () => Promise.reject(new Error("unused")),
            siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
            askHearers: () =>
              Promise.resolve({ owner: null, saver: null, people: [] }),
            takenNames: () => Promise.reject(new Error("unused")),
            ids: () => Promise.reject(new Error("unused")),
            rename: () => Promise.resolve("renamed" as const),
            placeholders: () => Promise.resolve(new Map()),
            codeOwners: () => Promise.reject(new Error("unused")),
            logins: async () => new Map(),
          },
          engine: noEngine,
        },
      };
      return fn({ context, claims: undefined, iss: undefined }, sent, script);
    },
  );
}

const DEST = "tenant:" + String(repo.tenantId) + "@0";

const created: Events.Def = {
  type: "repo.created",
  actor: null,
  subject: { kind: "repo", id: String(repo.repoId) },
  payload: { name: repo.name, visibility: repo.visibility, parentId: null },
};

/** A row's type and seq, whichever kind it's for. */
function typeAndSeq(v: unknown): string | null {
  return isObject(v) && isStr(v.type) && isInt(v.seq)
    ? v.type + "#" + String(v.seq)
    : null;
}

/** The types the destination's pending rows hold, in seq order. */
function pending(access: Repo.ContextAccess, dest = DEST): string[] {
  return ReplicationSql.selectPending(
    access.context.sql,
    dest,
    0,
    typeAndSeq,
  ).map(String);
}

describe("replication: recording", () => {
  it("records the repository's facts, an issue's feed row and its review entry, in order", async () => {
    const out = await withRepo((access) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      IssuesOps.openIssue(
        access,
        acting(OWNER, "admin"),
        {
          create: { title: "Broken", body: "It crashes on start", labels: [] },
          mentions: [],
        },
        T0 + 1,
      );
      // The owner's agent comments: its home (its owner's Tenant) goes with its act.
      IssuesOps.commentOn(
        access,
        acting(AGENT, "admin", OWNER),
        { number: 1, body: "Only on Safari @mona", mentions: [OWNER] },
        T0 + 2,
      );
      const events = ReplicationSql.selectPending(
        access.context.sql,
        DEST,
        0,
        parseEvent,
      );
      return {
        types: pending(access),
        facts: events[1],
        feed: events[2],
        review: events[3],
        agentFeed: events[4],
        commented: events.findLast(
          (e) => isObject(e) && e.type === "review/upsert",
        ),
      };
    });
    expect(out.types).toEqual([
      "repo/created#1",
      "repo/facts#2",
      "feed/event#3",
      "review/upsert#4",
      "feed/event#5",
      "review/upsert#6",
    ]);
    expect(out.facts).toMatchObject({
      type: "repo/facts",
      repoId: repo.repoId,
      parentId: null,
      pushedAt: null,
    });
    // The feed row names what it's about, with the title as it stands at the event.
    expect(out.feed).toMatchObject({
      type: "feed/event",
      actorId: OWNER,
      actorHome: null,
      kind: "issues.opened",
      subject: { kind: "issue", id: "1" },
      title: "Broken",
    });
    expect(out.agentFeed).toMatchObject({
      type: "feed/event",
      actorId: AGENT,
      actorHome: OWNER,
    });
    expect(out.review).toMatchObject({
      type: "review/upsert",
      entry: {
        repoId: repo.repoId,
        number: 1,
        kind: "issue",
        state: "open",
        title: "Broken",
        authorId: OWNER,
        assignees: [],
        requested: [],
        labelIds: [],
      },
      // Opening it mentions no one, and isn't a comment.
      added: { mentioned: [], commenter: null },
      // What search finds words in: the body as it was opened (the comment's own update follows).
      text: "It crashes on start",
    });
    // The comment's update carries the body, then the comment; and who the comment adds: its author
    // and its mentions.
    expect(out.commented).toMatchObject({
      type: "review/upsert",
      text: "It crashes on start\nOnly on Safari @mona",
      added: { mentioned: [OWNER], commenter: AGENT },
    });
  });

  it("sends each label once per change, and an entry its labels by id", async () => {
    const out = await withRepo((access) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const admin = acting(OWNER, "admin");
      // An unknown name is created as the issue takes it: the label's own event comes first.
      IssuesOps.openIssue(
        access,
        admin,
        {
          create: { title: "Broken", body: "", labels: ["Bug"] },
          mentions: [],
        },
        T0 + 1,
      );
      const opened = ReplicationSql.selectPending(
        access.context.sql,
        DEST,
        0,
        parseEvent,
      );
      const from = pending(access).length;
      // A rename and a delete are one event each, whatever carries the label.
      IssuesOps.saveLabel(
        access,
        admin,
        { name: "Bug", newName: "Defect", color: "d73a4a" },
        T0 + 2,
      );
      IssuesOps.deleteLabel(access, admin, "Defect", T0 + 3);
      const later = ReplicationSql.selectPending(
        access.context.sql,
        DEST,
        0,
        parseEvent,
      ).slice(from);
      return {
        label: opened.find((e) => isObject(e) && e.type === "repo/label"),
        review: opened.findLast(
          (e) => isObject(e) && e.type === "review/upsert",
        ),
        later: later.map((e) => (e.type === "repo/label" ? e.label : e.type)),
      };
    });
    const label = { labelId: 1, name: "Bug", color: "ededed", deleted: false };
    expect(out.label).toMatchObject({ type: "repo/label", label });
    expect(out.review).toMatchObject({ entry: { labelIds: [1] } });
    expect(out.later).toEqual([
      "feed/event",
      { ...label, name: "Defect", color: "d73a4a" },
      "feed/event",
      { ...label, name: "Defect", color: "d73a4a", deleted: true },
    ]);
  });

  it("records a rename and a visibility change, and the facts after every edit (its updatedAt moved)", async () => {
    const types = await withRepo((access) => {
      const edited = (payload: Events.Def["payload"]): Events.Def => ({
        type: "repo.edited",
        actor: null,
        subject: { kind: "repo", id: String(repo.repoId) },
        payload,
      });
      RecordEvent.event(
        access.context,
        edited({ renamedFrom: "old" }),
        T0,
        byOf(access.context.sql),
      );
      RecordEvent.event(
        access.context,
        edited({ visibilityFrom: "private" }),
        T0,
        byOf(access.context.sql),
      );
      RecordEvent.event(
        access.context,
        edited({ description: "x" }),
        T0,
        byOf(access.context.sql),
      );
      return pending(access);
    });
    expect(types).toEqual([
      "repo/renamed#1",
      "repo/facts#2",
      "repo/visibility#3",
      "repo/facts#4",
      "repo/facts#5",
    ]);
  });

  it("carries whether the repository is archived in its facts, and the Tenant reads facts from before without it", async () => {
    const carried = await withRepo((access) => {
      const archived = {
        ...repo,
        settings: { ...repo.settings, archived: true },
      };
      return [
        facts(access.context.sql, archived),
        facts(access.context.sql, repo),
      ];
    });
    expect(carried.map((f): unknown => Reflect.get(f, "archived"))).toEqual([
      true,
      false,
    ]);
    const [first] = carried;
    const sent = { ...first, seq: 1, at: T0 };
    expect(parseEvent(sent)).toMatchObject({
      type: "repo/facts",
      archived: true,
    });
    const { archived: _dropped, ...before } = sent as Record<string, unknown>;
    const parsed = parseEvent(before);
    expect(parsed).toMatchObject({ type: "repo/facts" });
    expect(parsed !== null && "archived" in parsed).toBe(false);
    expect(parseEvent({ ...sent, archived: "yes" })).toBeNull();
    expect(parseEvent(sent)).toMatchObject({ publicStatuses: false });
    expect(parseEvent({ ...sent, publicStatuses: "yes" })).toBeNull();
  });

  it("sends the facts from the ref-write door for every writer, the merge queue's too, and pushed_at only for a push", async () => {
    const out = await withRepo((access) => {
      const A = "a".repeat(40);
      const zero = "0".repeat(40);
      const by = (reason: Repo.RefReason): Refs.Write => ({
        act: actOf(OWNER),
        reason,
        session: null,
      });
      const queueRef = "refs/heads/gh-readonly-queue/main/pr-2-" + A;
      RefsOps.apply(
        access,
        [{ name: queueRef, old: zero, new: A, forced: false }],
        by("queue"),
        T0 + 1,
        true,
      );
      // A refused write moves nothing, and sends nothing.
      RefsOps.apply(
        access,
        [{ name: queueRef, old: zero, new: A, forced: false }],
        by("queue"),
        T0 + 2,
        true,
      );
      RefsOps.apply(
        access,
        [{ name: "refs/tags/v1", old: zero, new: A, forced: false }],
        by("push"),
        T0 + 3,
        true,
      );
      return {
        types: pending(access),
        events: ReplicationSql.selectPending(
          access.context.sql,
          DEST,
          0,
          parseEvent,
        ),
      };
    });
    expect(out.types).toEqual(["repo/facts#1", "repo/facts#2"]);
    expect(out.events[0]).toMatchObject({
      refs: 1,
      lastPush: null,
      pushedAt: null,
    });
    expect(out.events[1]).toMatchObject({
      refs: 2,
      lastPush: { accountId: OWNER, ref: "refs/tags/v1" },
      pushedAt: T0 + 3,
    });
  });

  it("sends a push to the feed only for a branch or a tag: other refs are machinery", async () => {
    const out = await withRepo((access) => {
      const pushed = (ref: string): Events.Def => ({
        type: "refs.pushed",
        actor: { accountId: AGENT, ownerId: OWNER },
        subject: { kind: "ref", id: ref },
        payload: {
          ref,
          old: "0".repeat(40),
          new: "a".repeat(40),
          forced: true,
        },
      });
      for (const ref of [
        "refs/land/lock",
        "refs/land/queue/001797492570882-githost-plat-record",
        "refs/locks/battery-large",
        "refs/heads/ended/githost/zones/20261217T101508Z",
        "refs/heads/main",
        "refs/tags/v1",
      ])
        RecordEvent.event(
          access.context,
          pushed(ref),
          T0,
          byOf(access.context.sql),
        );
      return ReplicationSql.selectPending(
        access.context.sql,
        DEST,
        0,
        (v: unknown) =>
          isObject(v) && isStr(v.type)
            ? v.type +
              (isObject(v.payload) && isStr(v.payload.ref)
                ? " " + v.payload.ref
                : "")
            : null,
      );
    });
    expect(out).toEqual([
      "feed/event refs/heads/main",
      "feed/event refs/tags/v1",
    ]);
  });

  it("clears a pack's stray tip when a ref reaches it, but not for a merge queue group's own ref", async () => {
    const G = "9".repeat(40);
    const zero = "0".repeat(40);
    const out = await withRepo((access) => {
      const { sql } = access.context;
      PacksSql.insert(
        sql,
        {
          key: "r1/group.pack",
          objects: 1,
          bytes: 100,
          agent: "x",
          cut: null,
          merged: null,
          stray: [G],
        },
        PacksSql.UNCOUNTED,
        T0,
      );
      const after = (name: string): readonly string[] | undefined => {
        RefsOps.apply(
          access,
          [{ name, old: zero, new: G, forced: false }],
          {
            act: actOf(OWNER),
            reason: "queue",
            session: null,
          },
          T0 + 1,
          true,
        );
        return PacksSql.select(sql)[0]?.stray;
      };
      return {
        group: after("refs/heads/gh-readonly-queue/main/pr-2-" + G),
        landed: after("refs/tags/landed"),
      };
    });
    // The group's ref goes with the group, and may go before it lands.
    expect(out).toEqual({ group: [G], landed: undefined });
  });

  it("carries the row's last push and refs, leaving out review refs and writes that aren't pushes", async () => {
    const out = await withRepo((access) => {
      const { sql } = access.context;
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const write = (
        reason: Repo.RefReason,
        accountId: number,
      ): Refs.Write => ({
        act: actOf(accountId),
        reason,
        session: null,
      });
      const move = (
        name: string,
        old: string,
        to: string,
        w: Refs.Write,
      ): void => {
        RefsSql.apply(
          sql,
          [{ name, old, new: to, forced: false }],
          w,
          T0,
          true,
        );
      };
      const seen = [facts(sql, repo)];
      move("refs/heads/main", "0".repeat(40), A, write("push", OWNER));
      move("refs/tags/v1", "0".repeat(40), A, write("push", OWNER));
      move("refs/heads/topic", "0".repeat(40), A, write("push", PERSON));
      // A pull's revision ref and a merge: neither is counted, nor the last push.
      move("refs/reviews/2/head", "0".repeat(40), B, write("push", OWNER));
      move("refs/heads/main", A, B, write("merge", OWNER));
      seen.push(facts(sql, repo));
      move("refs/heads/topic", A, "0".repeat(40), write("push", OWNER));
      seen.push(facts(sql, repo));
      return seen;
    });
    expect(out[0]).toMatchObject({ lastPush: null, refs: 0, openPulls: 0 });
    expect(out[1]).toMatchObject({
      lastPush: { accountId: PERSON, ref: "refs/heads/topic" },
      refs: 3,
    });
    // Deleting a branch is a push to it: the count drops and it's the last push.
    expect(out[2]).toMatchObject({
      lastPush: { accountId: OWNER, ref: "refs/heads/topic" },
      refs: 2,
    });
  });

  it("queues one delivery per destination however many events it records", async () => {
    const types = await withRepo((access) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      return access.context.sql
        .exec<{ type: string }>("SELECT type FROM actor_queue")
        .toArray()
        .map((r) => r.type);
    });
    expect(types).toEqual(["replication/deliver", "retention/step"]);
  });
});

describe("replication: delivery", () => {
  it("delivers in one call, then drops what was acked and is drained", async () => {
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const before = ReplicationOps.drained(access.context);
      const result = await ReplicationOps.deliver(access.context, DEST);
      return {
        before,
        result,
        sent,
        left: pending(access),
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.before).toBe(false);
    expect(out.result).toBe("done");
    expect(out.sent).toHaveLength(1);
    expect(out.sent[0]?.to).toBe(repo.tenantId);
    expect(out.sent[0]?.body.stream).toEqual({
      kind: "repo",
      id: repo.repoId,
      epoch: 0,
    });
    expect(out.sent[0]?.body.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(out.left).toEqual([]);
    expect(out.drained).toBe(true);
  });

  it("catches up to a Tenant that holds more, and resends what it lacks", async () => {
    const out = await withRepo(async (access, sent, script) => {
      for (let i = 0; i < 3; i += 1)
        RecordEvent.event(
          access.context,
          created,
          T0,
          byOf(access.context.sql),
        );
      script.answer = () => ({ resendFrom: 5 });
      const first = await ReplicationOps.deliver(access.context, DEST);
      script.answer = ackAll;
      const second = await ReplicationOps.deliver(access.context, DEST);
      return {
        first,
        second,
        seqs: sent.map((s) => s.body.events.map((e) => e.seq)),
      };
    });
    expect(out.first).toBe("more");
    expect(out.second).toBe("done");
    // Each repo.created records the repository and its facts: six events, the last two resent.
    expect(out.seqs).toEqual([
      [1, 2, 3, 4, 5, 6],
      [5, 6],
    ]);
  });

  it("drops a destination that answers 410, and the stream is drained", async () => {
    const out = await withRepo(async (access, _sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = () => {
        throw new HttpError({
          status: 410,
          type: "stream-superseded",
          message: "gone",
        });
      };
      const result = await ReplicationOps.deliver(access.context, DEST);
      return {
        result,
        cursor: ReplicationSql.selectCursor(access.context.sql, DEST),
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.result).toBe("done");
    expect(out.cursor).toBeUndefined();
    expect(out.drained).toBe(true);
  });

  it("keeps the events through a failure and retries later, backing off", async () => {
    const out = await withRepo(async (access, _sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = () => {
        throw new Error("unreachable");
      };
      const before = Date.now();
      await ReplicationOps.deliverQueued(access.context, DEST, 2);
      const queued = access.context.sql
        .exec<{ scheduled: number; payload: string }>(
          "SELECT scheduled, payload FROM actor_queue ORDER BY messageId DESC LIMIT 1",
        )
        .toArray()[0];
      return { before, queued, left: pending(access) };
    });
    expect(out.left).toEqual(["repo/created#1", "repo/facts#2"]);
    expect(out.queued?.scheduled).toBeGreaterThanOrEqual(out.before + 8_000);
    expect(out.queued?.payload).toContain('"attempt":3');
  });

  it("ends the old payer's stream with removed and starts the new one's at seq 1 on a transfer", async () => {
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const { storage, sql } = access.context;
      AuditSql.act(storage, { actor: Audit.NOBODY, now: T0 }, () => {
        sql.exec(
          "UPDATE repo SET tenant_id = ?, owner_id = ?, generation = 1",
          77,
          77,
        );
      });
      RecordEvent.event(
        access.context,
        {
          type: "repo.transferred",
          actor: null,
          subject: { kind: "repo", id: String(repo.repoId) },
          payload: {},
        },
        T0,
        byOf(access.context.sql),
      );
      const old = pending(access);
      const fresh = pending(access, "tenant:77@1");
      await ReplicationOps.deliver(access.context, "tenant:77@1");
      return { old, fresh, sent };
    });
    expect(out.old).toEqual([
      "repo/created#1",
      "repo/facts#2",
      "repo/removed#3",
    ]);
    expect(out.fresh).toEqual(["repo/created#1", "repo/facts#2"]);
    expect(out.sent[0]?.to).toBe(77);
    expect(out.sent[0]?.body.stream.epoch).toBe(1);
    expect(out.sent[0]?.body.events[0]).toMatchObject({
      type: "repo/created",
      ownerId: 77,
    });
  });

  it("retries a destination that isn't constructed yet, and delivers once it is", async () => {
    const out = await withRepo(async (access, sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = () => {
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
      };
      const first = await ReplicationOps.deliver(access.context, DEST, 0);
      const kept = pending(access);
      script.answer = ackAll;
      const second = await ReplicationOps.deliver(access.context, DEST, 1);
      return { first, kept, second, calls: sent.length, left: pending(access) };
    });
    expect(out.first).toBe("failed");
    expect(out.kept).toEqual(["repo/created#1", "repo/facts#2"]);
    expect(out.second).toBe("done");
    expect(out.calls).toBe(2);
    expect(out.left).toEqual([]);
  });

  it("takes a 404 that lasts a day of retries as gone", async () => {
    const out = await withRepo(async (access, _sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = () => {
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
      };
      const result = await ReplicationOps.deliver(access.context, DEST, 160);
      return { result, drained: ReplicationOps.drained(access.context) };
    });
    expect(out.result).toBe("done");
    expect(out.drained).toBe(true);
  });
});

describe("replication: the feed", () => {
  it("leaves out whom an event tells and what each hears, which are notify's", async () => {
    const out = await withRepo((access) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      RecordEvent.event(
        access.context,
        {
          type: "record.file_changed",
          actor: { accountId: OWNER, ownerId: null },
          subject: { kind: "file", id: "issues/ship.md" },
          payload: {
            path: "issues/ship.md",
            title: "Ship?",
            number: null,
            tell: [{ accountId: AGENT, reason: "comment", reach: "send" }],
            own: { [String(AGENT)]: { why: "It reads acme/secret#12." } },
          },
        },
        T0 + 1,
        byOf(access.context.sql),
      );
      return ReplicationSql.selectPending(
        access.context.sql,
        DEST,
        0,
        parseEvent,
      ).findLast((e) => isObject(e) && e.type === "feed/event");
    });
    expect(out).toMatchObject({
      kind: "record.file_changed",
      payload: { path: "issues/ship.md", title: "Ship?", number: null },
    });
    expect(JSON.stringify(out)).not.toMatch(/tell|own|secret/);
  });
});

describe("replication: notifications", () => {
  it("puts an issue's notifications on each recipient's Inbox stream, and delivers them there in one call", async () => {
    const out = await withRepo(async (access, sent) => {
      IssuesOps.openIssue(
        access,
        acting(OWNER, "admin"),
        {
          create: {
            title: "Kiosk drops a frame",
            labels: [],
            assignees: [PERSON],
          },
          mentions: [],
        },
        T0,
      );
      const person = "inbox:" + String(PERSON) + "@0";
      const owner = "inbox:" + String(OWNER) + "@0";
      const queued = pending(access, person);
      const result = await ReplicationOps.deliver(access.context, person);
      return {
        queued,
        ownerQueued: pending(access, owner),
        result,
        sent,
        left: pending(access, person),
      };
    });
    // Opening with an assignee records issues.opened and issues.assigned: the assignee is told once,
    // and the opener gets a look for each.
    expect(out.queued).toEqual(["inbox/delivery#1"]);
    expect(out.ownerQueued).toEqual(["inbox/delivery#1", "inbox/delivery#2"]);
    expect(out.result).toBe("done");
    expect(out.sent).toHaveLength(1);
    expect(out.sent[0]).toMatchObject({
      kind: "inbox",
      to: PERSON,
      body: {
        stream: { kind: "repo", id: repo.repoId, epoch: 0 },
        events: [
          {
            seq: 1,
            type: "inbox/delivery",
            delivery: {
              reason: "assign",
              look: false,
              subject: {
                type: "Issue",
                number: 1,
                title: "Kiosk drops a frame",
              },
            },
          },
        ],
      },
    });
    expect(out.left).toEqual([]);
  });

  it.each([
    ["first", [1], [2, 3]],
    ["between two it can", [2], [1, 3]],
    ["last", [3], [1, 2]],
  ] as const)(
    "sends on an event it can't read, %s in line, so the Inbox refuses that one and takes the rest",
    async (_, unread, read) => {
      const out = await withRepo(async (access, sent, script) => {
        const { sql } = access.context;
        const to = ReplicationOps.inboxDest(repo, PERSON);
        const dest = "inbox:" + String(PERSON) + "@0";
        for (const n of [1, 2, 3])
          ReplicationSql.append(
            sql,
            to,
            {
              type: "inbox/watch-delete",
              at: T0,
              watch: { repoId: repo.repoId, watchId: "w" + String(n) },
            },
            T0,
          );
        // As a version whose events this one no longer has left it.
        for (const seq of unread)
          sql.exec(
            "UPDATE replication_out SET event = json_set(event, '$.type', 'inbox/gone') WHERE dest = ? AND seq = ?",
            dest,
            seq,
          );
        // As the Inbox reads a batch and answers it.
        const taken: number[] = [];
        script.answer = (body) => {
          const { events } = StreamOps.parse(JSON.parse(JSON.stringify(body)));
          const next = (taken.at(-1) ?? 0) + 1;
          if ((events[0]?.seq ?? next) > next) return { resendFrom: next };
          taken.push(...events.map((e) => e.seq));
          return {
            acked: events.at(-1)?.seq ?? 0,
            refused: events.filter((e) => e.applied === null).map((e) => e.seq),
          };
        };
        const result = await ReplicationOps.deliver(access.context, dest);
        const [batch] = sent;
        return {
          result,
          sent: sent.length,
          left: pending(access, dest),
          applied: StreamOps.parse(
            JSON.parse(JSON.stringify(batch?.body)),
          ).events.flatMap((e) => (e.applied === null ? [] : [e.seq])),
        };
      });
      expect(out).toEqual({ result: "done", sent: 1, left: [], applied: read });
    },
  );
});
