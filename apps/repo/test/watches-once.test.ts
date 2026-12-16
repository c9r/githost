// Watches that answer once (watches-once-ops.ts) over real DO SQL: each thing waited on, told once
// when it's done, answered at once when it already is, and told that it didn't happen at the end.
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as CiDispatchSql from "../src/ci/ci-dispatch-sql.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import type * as Events from "../src/events/events.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as Watches from "../src/watches/watches.ts";
import * as WatchesOnceArm from "../src/watches/watches-once-arm.ts";
import * as WatchesOnceOps from "../src/watches/watches-once-ops.ts";
import * as WatchesOps from "../src/watches/watches-ops.ts";
import * as WebhooksOps from "../src/webhooks/webhooks-ops.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  T0,
  acting,
  queued,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const SHA = "a".repeat(40);
const me = acting(AGENT, "read", OWNER);

const issue = (access: Repo.ContextAccess): number =>
  IssuesOps.openIssue(
    access,
    acting(OWNER, "admin"),
    { create: { title: "Login fails" }, mentions: [] },
    T0,
  ).number;

function close(access: Repo.ContextAccess, n: number, at: number): void {
  const row = IssuesSql.selectRow(access.context.sql, n);
  if (row === undefined) throw new Error("no issue " + String(n));
  IssuesOps.setState(
    access,
    acting(OTHER, "write"),
    row,
    { state: "closed", stateReason: "completed" },
    at,
  );
}

const wait = (
  access: Repo.ContextAccess,
  thing: Watches.Thing,
  id = "w",
  now = T0,
): Watches.OnceAnswer =>
  WatchesOnceOps.put(access, me, id, { thing, why: "then I merge #3" }, now);

/** The answers on the outbox, with the state each carries. */
function told(
  access: Repo.ContextAccess,
): { readonly delivery: Inbox.Delivery; readonly done: unknown }[] {
  return access.context.sql
    .exec<{ event: string }>(
      "SELECT event FROM replication_out WHERE dest LIKE 'inbox:%' ORDER BY seq",
    )
    .toArray()
    .map((r) => JSON.parse(r.event) as { delivery?: Inbox.Delivery })
    .flatMap((i) =>
      i.delivery?.reason === "watch_done"
        ? [
            {
              delivery: i.delivery,
              done: JSON.parse(
                i.delivery.state?.now["done"] ?? "null",
              ) as unknown,
            },
          ]
        : [],
    );
}

const asks = (access: Repo.ContextAccess): number =>
  queued(access).filter((q) => q.type === "watches/done").length;

/** An issue kept as a file at `path`, `state` as its front matter says: its number. */
function issueFile(
  access: Repo.ContextAccess,
  path: string,
  state: string,
  number?: number,
): number {
  const { sql } = access.context;
  RecordSql.putFile(sql, "record_files", {
    path,
    project: "",
    kind: "issue",
    issue: null,
    title: "Checkout is slow",
    front: JSON.stringify({ state }),
    state,
    body: "",
    body_truncated: 0,
    branch: null,
    diverged: 0,
    oid: null,
    added_sha: null,
    added_at: null,
    added_by: null,
    changed_sha: null,
    changed_at: null,
    changed_by: null,
    decided_sha: null,
    decided_at: null,
    decided_by: null,
    known: 1,
    feedback_sha: null,
    feedback_at: null,
    feedback_by: null,
    built_from: SHA,
    parent: null,
    parent_written: null,
    parent_rel: null,
    parent_top: null,
    changed_keys: null,
  });
  return number ?? IssuesSql.allocateNumber(sql, "file", path, T0);
}

describe("a watch on one thing", () => {
  it("waits for an issue kept as a file, and tells its watcher once when its state closes", async () => {
    await withCollab((access) => {
      const path = "issues/00001.md";
      const n = issueFile(access, path, "todo");
      const thing: Watches.Thing = `issue/${String(n)}`;
      expect(wait(access, thing)).toMatchObject({
        waitsFor: "issue #" + String(n) + " to close",
      });
      // Its close, as the record pass raises it for a file.
      issueFile(access, path, "done", n);
      WatchesOnceArm.eventRecorded(
        access.context.sql,
        {
          type: "issues.closed",
          actor: { accountId: OTHER, ownerId: null },
          subject: { kind: "issue", id: String(n) },
          payload: { file: path },
        },
        [{ event: "issues", action: "closed" }],
      );
      expect(asks(access)).toBe(1);
      WatchesOnceOps.doneStep(access, thing, T0 + 2000);
      WatchesOnceOps.doneStep(access, thing, T0 + 3000);
      const all = told(access);
      expect(all).toHaveLength(1);
      expect(all[0]?.delivery.subject).toMatchObject({
        type: "Issue",
        number: n,
        title: "Checkout is slow",
      });
      expect(all[0]?.done).toMatchObject({ what: "closed" });
      // Closed already: answered at once, and nothing kept.
      expect(wait(access, thing, "again")).toMatchObject({
        done: { what: "closed", by: null },
      });
      expect(WatchesOps.list(access, me).watches).toEqual([]);
      // A file is an issue, never a pull request.
      expect(thrown(() => wait(access, `pull/${String(n)}`)).status).toBe(422);
    });
  });

  it("waits for an issue, and tells its watcher once when it closes", async () => {
    await withCollab((access) => {
      const n = issue(access);
      expect(wait(access, `issue/${String(n)}`)).toMatchObject({
        waitsFor: "issue #" + String(n) + " to close",
        watch: { watchId: "w", paths: [] },
      });
      expect(asks(access)).toBe(0);
      close(access, n, T0 + 1000);
      expect(asks(access)).toBe(1);
      WatchesOnceOps.doneStep(access, `issue/${String(n)}`, T0 + 2000);
      WatchesOnceOps.doneStep(access, `issue/${String(n)}`, T0 + 3000);
      const all = told(access);
      expect(all).toHaveLength(1);
      expect(all[0]?.delivery).toMatchObject({
        subject: { type: "Issue", number: n, title: "Login fails" },
        actor: { accountId: OTHER },
      });
      expect(all[0]?.done).toEqual({
        what: "closed as completed",
        how: "",
        askedAt: T0,
        why: "then I merge #3",
      });
      expect(WatchesOps.list(access, me).watches).toEqual([]);
    });
  });

  it("answers at once when it's done already, and keeps nothing", async () => {
    await withCollab((access) => {
      const n = issue(access);
      close(access, n, T0 + 1);
      expect(wait(access, `issue/${String(n)}`)).toMatchObject({
        done: { what: "closed as completed", by: { accountId: OTHER } },
      });
      expect(WatchesOps.list(access, me).watches).toEqual([]);
    });
  });

  it("says nothing when the thing isn't done after all", async () => {
    await withCollab((access) => {
      const n = issue(access);
      wait(access, `issue/${String(n)}`);
      WatchesOnceOps.doneStep(access, `issue/${String(n)}`, T0 + 1);
      expect(told(access)).toEqual([]);
      expect(WatchesOps.list(access, me).watches).toHaveLength(1);
    });
  });

  it("waits for a commit whose builds aren't decided, then tells that none run", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      const body = {
        sha: SHA,
        ref: "refs/heads/main",
        event: "push",
      };
      sql.exec(
        "INSERT INTO ci_dispatches (dispatch_id, event_id, body, actor_id, actor_owner_id, state, tries, next_at, created_at, act) VALUES ('d1', 'e1', ?, ?, NULL, 'pending', 0, ?, ?, 0)",
        JSON.stringify(body),
        OTHER,
        T0,
        T0,
      );
      // Asked of a comment's commit after it: its builds are the code's.
      const said = "b".repeat(40);
      ProvenanceSql.recordCommits(
        sql,
        [said],
        {
          act: actOf(OTHER),
          reason: "push",
          session: null,
          as: "issue",
          standsFor: { oid: SHA, since: 1 },
        },
        1,
        T0,
      );
      expect(wait(access, `commit/${said}`)).toMatchObject({
        waitsFor: expect.stringContaining("hasn't worked out yet") as unknown,
        watch: { once: { thing: `commit/${SHA}` } },
      });
      WatchesOnceArm.dispatchMoved(sql, {
        sha: said,
        ref: "refs/heads/main",
        event: "workflow_dispatch",
      });
      expect(asks(access)).toBe(1);
      CiDispatchSql.markEnded(sql, { dispatchId: "d1" }, "refused", "none");
      WatchesOnceOps.doneStep(access, `commit/${SHA}`, T0 + 5);
      expect(told(access)).toMatchObject([
        {
          delivery: {
            subject: {
              type: "CheckSuite",
              id: SHA,
              title: "Builds of aaaaaaa",
            },
            actor: { accountId: OTHER },
          },
          done: { what: "no builds run for this commit", how: "pushed" },
        },
      ]);
    });
  });

  it("waits for a run, and for its commit, and tells both when the run finishes", async () => {
    await withCollab((access) => {
      const { sql, entity } = access.context;
      const { runId } = CiRunsSql.insertRun(
        sql,
        entity.repoId,
        {
          workflowId: CiRunsSql.registerWorkflow(
            sql,
            entity.repoId,
            { path: ".githost/workflows/ci.yml", name: "CI" },
            T0,
          ).workflowId,
          title: "Wrap the header",
          event: "push",
          headOid: SHA,
          headBranch: "main",
          actor: { accountId: OTHER, ownerId: null },
          triggeringActor: { accountId: OTHER, ownerId: null },
          act: Acts.NOBODY,
          noSecrets: null,
          status: "in_progress",
          pulls: [],
        },
        T0,
      );
      const run: Watches.Thing = `run/${String(runId)}`;
      const finished: Events.Def = {
        type: "runs.completed",
        actor: null,
        subject: { kind: "run", id: String(runId) },
        payload: { status: "completed", headOid: SHA },
      };
      const record = (): void =>
        WatchesOnceArm.eventRecorded(
          sql,
          finished,
          WebhooksOps.githubEvents(finished),
        );
      // Nobody waits: nothing is queued.
      record();
      expect(asks(access)).toBe(0);
      expect(wait(access, run, "run")).toMatchObject({
        waitsFor: "build " + String(runId) + " to finish",
      });
      expect(wait(access, `commit/${SHA}`, "commit")).toMatchObject({
        waitsFor: "1 build of the commit to finish",
      });
      CiRunsSql.updateRunState(
        sql,
        runId,
        { status: "completed", conclusion: "failure" },
        T0 + 1,
      );
      record();
      expect(asks(access)).toBe(2);
      WatchesOnceOps.doneStep(access, run, T0 + 2);
      WatchesOnceOps.doneStep(access, `commit/${SHA}`, T0 + 2);
      expect(told(access).map((t) => t.done)).toMatchObject([
        { what: "finished: failure", how: "started" },
        { what: "1 build finished: 1 failure", how: "started" },
      ]);
    });
  });

  it("tells them it hasn't happened when its time is up, as their own act, once", async () => {
    await withCollab((access) => {
      const n = issue(access);
      wait(access, `issue/${String(n)}`);
      const end = T0 + Watches.ONCE_MS;
      expect(
        queued(access).find((q) => q.type === "watches/expire")?.scheduled,
      ).toBe(end);
      WatchesOnceOps.expireStep(access, end - 1);
      expect(told(access)).toEqual([]);
      WatchesOnceOps.expireStep(access, end);
      WatchesOnceOps.expireStep(access, end + 1);
      expect(told(access)).toMatchObject([
        {
          delivery: { actor: { accountId: AGENT } },
          done: {
            what: "hasn't happened in 30 days, so this watch has ended",
            how: "asked",
          },
        },
      ]);
    });
  });

  it("refuses what isn't there, the wrong kind, and one past the cap", async () => {
    await withCollab((access) => {
      const n = issue(access);
      expect(thrown(() => wait(access, "run/9")).status).toBe(404);
      expect(thrown(() => wait(access, "issue/999")).status).toBe(404);
      expect(thrown(() => wait(access, `pull/${String(n)}`)).status).toBe(422);
      for (let i = 0; i < Watches.ONCE_EACH; i += 1)
        wait(access, `issue/${String(n)}`, "w" + String(i));
      expect(
        thrown(() => wait(access, `issue/${String(n)}`, "more")).status,
      ).toBe(422);
      // Replacing one is no more.
      wait(access, `issue/${String(n)}`, "w0");
    });
  });

  it("reads a thing and a why, refusing what isn't one", () => {
    expect(WatchesOnceOps.parseThing("run/41")).toBe("run/41");
    for (const bad of ["run/0", "commit/abc1234", "file/a", "", 3])
      expect(thrown(() => WatchesOnceOps.parseThing(bad)).status).toBe(422);
    expect(thrown(() => WatchesOnceOps.parseWhy(" ")).status).toBe(422);
    expect(
      thrown(() => WatchesOnceOps.parseWhy("x".repeat(Watches.WHY_MAX + 1)))
        .status,
    ).toBe(422);
  });
});
