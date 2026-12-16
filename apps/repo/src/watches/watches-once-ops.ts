// Watches that answer once: "tell me when build 41 finishes", about oneself, gone once it's told.
//
// - One question decides everything: `outcomeOf`, where the thing stands now. It's asked when the
//   watch is made (a thing already done answers then, and nothing is kept), when the thing moves
//   (watches-once-arm.ts queues watches/done), and when the watch expires, so an event that was
//   never recorded is still found.
// - A step tells at most TELL_PAGE watches: each row goes in the same transaction that puts its
//   delivery on the outbox, so a step run twice tells no one twice. No subrequests, however many wait.
// - The watcher's asking is what lets the answer wake them (auth's wakeCheck, reason `watch_done`).
//   `by` is who did it, as the record has it: an agent with no budget is woken only by its own tree.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiCommitSql from "../ci/ci-commit-sql.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as ActorRef from "../inbox/actor-ref.ts";
import type * as Inbox from "../inbox/inbox.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as RecordSql from "../record/record-sql.ts";
import type { Action } from "../repo/actions.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Watches from "./watches.ts";
import * as WatchesOps from "./watches-ops.ts";
import * as WatchesSql from "./watches-sql.ts";

/** Watches one step tells at most (two outbox puts each). */
const TELL_PAGE = 50;
const DAY_MS = 86_400_000;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

const THING =
  /^(?:(run|issue|pull)\/([1-9]\d{0,14})|(commit)\/([0-9a-f]{40}))$/;

/** A thing's kind and id. Written by parseThing, so it reads. */
function partsOf(thing: Watches.Thing): {
  readonly kind: Watches.ThingKind;
  readonly id: string;
} {
  const slash = thing.indexOf("/");
  return {
    kind: thing.slice(0, slash) as Watches.ThingKind,
    id: thing.slice(slash + 1),
  };
}

/** What a caller names as the thing, or a 422. */
function parseThing(v: unknown): Watches.Thing {
  return typeof v === "string" && THING.test(v)
    ? (v as Watches.Thing)
    : fail(
        422,
        "invalid",
        "a watch that answers once names a run, an issue or a pull request by its number, or a commit by its full 40-character sha",
      );
}

/** What reading the thing asks of the caller, when the watch is made. */
const READS: Readonly<Record<Watches.ThingKind, Action>> = {
  run: "builds:watch",
  commit: "builds:watch",
  issue: "issues:read",
  pull: "pulls:read",
};
const readsOf = (thing: Watches.Thing): Action => READS[partsOf(thing).kind];

/** The caller's reason, in their words: 1 to WHY_MAX characters. */
function parseWhy(v: unknown): string {
  const why = typeof v === "string" ? v.trim() : "";
  return why !== "" && why.length <= Watches.WHY_MAX
    ? why
    : fail(
        422,
        "invalid",
        "why is required, at most " +
          String(Watches.WHY_MAX) +
          " characters: you're told it with the answer, when you may have forgotten",
      );
}

/** Where a thing stands: done, or what it still waits for; undefined when there's no such thing. */
type Standing =
  | { readonly done: Watches.Done }
  | { readonly waitsFor: string }
  | undefined;

const CONCLUSION: Readonly<Record<string, string>> = {
  action_required: "waiting for approval",
  timed_out: "timed out",
  startup_failure: "failed to start",
  cancelled: "canceled",
};
const ended = (conclusion: string | null): string =>
  CONCLUSION[conclusion ?? ""] ?? conclusion ?? "no conclusion";

const count = (n: number, one: string): string =>
  String(n) + " " + one + (n === 1 ? "" : "s");

function runStanding(access: Repo.ContextAccess, runId: number): Standing {
  const { sql, entity } = access.context;
  const run = CiRunsSql.selectRun(sql, entity.repoId, runId);
  if (run === undefined) return undefined;
  const again = run.dispatch?.state;
  if (run.status !== "completed" || again === "pending" || again === "sent")
    return {
      waitsFor:
        run.status === "completed"
          ? "build " + String(runId) + " to run again"
          : "build " + String(runId) + " to finish",
    };
  return {
    done: {
      what: "finished: " + ended(run.conclusion),
      how: "started",
      by: run.triggeringActor,
    },
  };
}

function commitStanding(access: Repo.ContextAccess, oid: Repo.Oid): Standing {
  const b = CiCommitSql.selectCommitBuilds(access.context.sql, oid);
  if (b.undecided > 0)
    return {
      waitsFor:
        "the commit's builds: githost hasn't worked out yet which ones it starts",
    };
  if (b.going > 0)
    return { waitsFor: count(b.going, "build") + " of the commit to finish" };
  const all = [...b.ended.values()].reduce((a, n) => a + n, 0);
  return {
    done:
      all === 0
        ? { what: "no builds run for this commit", how: "pushed", by: b.by }
        : {
            what:
              count(all, "build") +
              " finished: " +
              [...b.ended]
                .map(([c, n]) => String(n) + " " + ended(c))
                .join(", "),
            how: "started",
            by: b.by,
          },
  };
}

const actor = (id: number | null, ownerId: number | null): Repo.Actor | null =>
  id === null ? null : { accountId: id, ownerId };

/** An issue kept as a file (`path`): closed when its state, by its project's schema, is the closed one. */
function fileStanding(
  sql: Repo.Context["sql"],
  number: number,
  path: string,
): Standing {
  const row = RecordSql.selectListed(sql, path);
  if (row === undefined) return undefined;
  const keys = RecordOps.issueKeysOf(
    sql,
    row.project,
    RecordOps.issuesFolderOf(sql),
  );
  // Written by the record pass, from the file's front matter.
  const front = JSON.parse(row.front) as Record<string, unknown>;
  const value = front[keys.state.key];
  const state = Array.isArray(value) ? (value as unknown[])[0] : value;
  if (state !== keys.state.closed)
    return { waitsFor: "issue #" + String(number) + " to close" };
  // Who closed it: a commit's author line names anyone, so nobody is named.
  return { done: { what: "closed", how: "", by: null } };
}

function issueStanding(
  access: Repo.ContextAccess,
  kind: "issue" | "pull",
  number: number,
): Standing {
  const { sql } = access.context;
  const file =
    kind === "issue" ? IssuesSql.selectFilePath(sql, number) : undefined;
  if (file !== undefined) return fileStanding(sql, number, file);
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) return undefined;
  if (row.state !== "closed")
    return {
      waitsFor:
        (kind === "pull" ? "pull request #" : "issue #") +
        String(number) +
        " to " +
        (kind === "pull" ? "merge or close" : "close"),
    };
  const closedBy = actor(row.closedById, row.closedByOwnerId);
  if (row.mergedAt === null)
    return {
      done: {
        what:
          kind === "pull"
            ? "closed without merging"
            : "closed as " + (row.stateReason ?? "completed").replace("_", " "),
        how: "",
        by: closedBy,
      },
    };
  const pull = PullsSql.selectRow(sql, number);
  return {
    done: {
      what: "merged",
      how: "",
      by:
        pull === undefined
          ? closedBy
          : actor(pull.mergedById, pull.mergedByOwnerId),
    },
  };
}

function standingOf(
  access: Repo.ContextAccess,
  thing: Watches.Thing,
): Standing {
  const { kind, id } = partsOf(thing);
  switch (kind) {
    case "run":
      return runStanding(access, Number(id));
    case "commit":
      return commitStanding(access, id);
    case "issue":
    case "pull":
      return issueStanding(access, kind, Number(id));
  }
}

/** Whether there's such a thing to watch: a 404 or a 422 that says what to name instead. */
function requireThing(access: Repo.ContextAccess, thing: Watches.Thing): void {
  const { kind, id } = partsOf(thing);
  const { sql, entity } = access.context;
  if (kind === "commit") return;
  const n = Number(id);
  if (kind === "run") {
    if (CiRunsSql.selectRun(sql, entity.repoId, n) === undefined)
      fail(404, "not-found", "no run " + id);
    return;
  }
  if (IssuesSql.selectFilePath(sql, n) !== undefined) {
    if (kind === "pull") fail(422, "invalid", "#" + id + " is an issue");
    return;
  }
  const row = IssuesSql.selectRow(sql, n);
  if (row === undefined)
    fail(404, "not-found", "no issue or pull request #" + id);
  else if ((row.isPull !== 0) !== (kind === "pull"))
    fail(
      422,
      "invalid",
      "#" + id + " is " + (kind === "pull" ? "an issue" : "a pull request"),
    );
}

/**
 * `PUT /watches/:id/once`: the caller's watch on `thing`, made or replaced, or its answer when the
 * thing is done already: then the watch isn't kept, and what had its id is gone.
 */
function putOnce(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  watchId: string,
  asked: { readonly thing: Watches.Thing; readonly why: string },
  now: number,
): Watches.OnceAnswer {
  WatchesOps.checkId(watchId);
  const { context } = access;
  // A commit that only adds an issue or a comment starts no builds: it waits on the code's under it.
  const named = partsOf(asked.thing);
  const ask =
    named.kind === "commit"
      ? {
          ...asked,
          thing:
            `commit/${ProvenanceSql.codeOf(context.sql, named.id)}` as const,
        }
      : asked;
  const ref = { accountId: acting.actor.accountId, watchId };
  return context.storage.transactionSync(() => {
    requireThing(access, ask.thing);
    const standing = standingOf(access, ask.thing);
    if (standing !== undefined && "done" in standing) {
      WatchesOps.drop(access, ref, now);
      return { done: standing.done };
    }
    const { sql } = context;
    const had = WatchesSql.select(sql, ref);
    if (had?.once === undefined) {
      if (WatchesSql.countOnce(sql, ref.accountId) >= Watches.ONCE_EACH)
        fail(
          422,
          "invalid",
          "you're waiting on " +
            String(Watches.ONCE_EACH) +
            " things in this repository, the most it keeps for you; remove a watch first",
        );
      if (WatchesSql.countOnce(sql, null) >= Watches.ONCE_REPO)
        fail(422, "invalid", "this repository keeps no more watches like this");
    }
    const expiresAt = now + Watches.ONCE_MS;
    const watch = WatchesOps.replace(
      access,
      { ...ref, ref: null, paths: [], once: { ...ask, expiresAt } },
      now,
    );
    if (WatchesSql.armExpire(sql, expiresAt)) queueExpire(sql, expiresAt);
    return { watch, waitsFor: standing?.waitsFor ?? "" };
  });
}

const queueExpire = (sql: Repo.Context["sql"], due: number): void => {
  QueueSql.enqueue(
    sql,
    { type: "watches/expire" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
};

/** An issue file's title, by its number. */
function fileTitle(
  sql: Repo.Context["sql"],
  number: number,
): string | undefined {
  const path = IssuesSql.selectFilePath(sql, number);
  return path === undefined
    ? undefined
    : RecordSql.selectListed(sql, path)?.title;
}

/** The thing as a notification's subject. Its title is githost's words, or an issue's own title. */
function subjectOf(
  access: Repo.ContextAccess,
  thing: Watches.Thing,
): Inbox.Subject {
  const { kind, id } = partsOf(thing);
  const { sql, entity } = access.context;
  const repo = "/repos/" + String(entity.repoId);
  if (kind === "run")
    return {
      type: "CheckSuite",
      id,
      title: "Build " + id,
      url: repo + "/actions/runs/" + id,
    };
  if (kind === "commit")
    return {
      type: "CheckSuite",
      id,
      title: "Builds of " + id.slice(0, 7),
      url: repo + "/commit/" + id,
    };
  const pull = kind === "pull";
  return {
    type: pull ? "PullRequest" : "Issue",
    number: Number(id),
    title:
      IssuesSql.selectRow(sql, Number(id))?.title ??
      fileTitle(sql, Number(id)) ??
      "#" + id,
    url: repo + (pull ? "/pulls/" : "/issues/") + id,
  };
}

/** Tell the watch's answer and end it, in the step's transaction. */
function tell(
  access: Repo.ContextAccess,
  w: Watches.Val & { readonly once: Watches.Once },
  done: Watches.Done,
  now: number,
): void {
  const { entity } = access.context;
  const { thing, why } = w.once;
  WatchesOps.drop(access, w, now);
  const said: Inbox.DoneFacet = {
    what: done.what,
    how: done.how,
    askedAt: w.updatedAt,
    why,
  };
  const delivery: Inbox.Delivery = {
    event:
      "r" +
      String(entity.repoId) +
      ".once." +
      w.watchId +
      "." +
      String(w.updatedAt),
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: subjectOf(access, thing),
    reason: "watch_done",
    involved: null,
    actor:
      done.by === null
        ? null
        : ActorRef.actorRef(done.by.accountId, done.by.ownerId),
    retiredMentionId: null,
    watch: null,
    state: { v: now, now: { done: JSON.stringify(said) }, was: { done: "" } },
    look: false,
    admin: false,
    at: now,
  };
  WatchesOps.outbox(access, now).put(Notify.inboxDest(w.accountId), {
    type: "inbox/delivery",
    at: now,
    delivery,
  });
}

/** A run that was queued and then went: the runner found its workflow doesn't run for the commit. */
const NEVER_RAN: Watches.Done = {
  what: "never started: its workflow doesn't run for this commit",
  how: "",
  by: null,
};

/** watches/done: one page of who waits on `thing`, told, when it's done. */
function doneStep(
  access: Repo.ContextAccess,
  thing: Watches.Thing,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const standing =
      standingOf(access, thing) ??
      (partsOf(thing).kind === "run" ? { done: NEVER_RAN } : undefined);
    if (standing === undefined || !("done" in standing)) return;
    const page = WatchesSql.selectWaiting(context.sql, thing, TELL_PAGE + 1);
    for (const w of page.slice(0, TELL_PAGE))
      tell(access, w, standing.done, now);
    if (page.length > TELL_PAGE)
      QueueSql.enqueue(
        context.sql,
        { type: "watches/done", thing },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** watches/expire: one page of watches past their time, told how things stand, and the next armed. */
function expireStep(access: Repo.ContextAccess, now: number): void {
  const { context } = access;
  const { sql } = context;
  context.storage.transactionSync(() => {
    for (const w of WatchesSql.selectExpired(sql, now, TELL_PAGE)) {
      const standing = standingOf(access, w.once.thing);
      tell(
        access,
        w,
        standing !== undefined && "done" in standing
          ? standing.done
          : {
              what:
                "hasn't happened in " +
                String(Watches.ONCE_MS / DAY_MS) +
                " days, so this watch has ended",
              how: "asked",
              // Nobody's act but the watcher's own asking, so it wakes them with or without a budget.
              by: actor(w.accountId, null),
            },
        now,
      );
    }
    const next = WatchesSql.selectNextExpiry(sql);
    WatchesSql.setExpireDue(sql, next);
    if (next !== null) queueExpire(sql, Math.max(next, now));
  });
}

export { doneStep, expireStep, parseThing, parseWhy, putOnce as put, readsOf };
