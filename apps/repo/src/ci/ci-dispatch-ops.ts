// CI dispatch (design/repo.md, ci): an event that can start workflows becomes a pending dispatch, in
// the transaction that records the event, and `ci/dispatch` plans what's due, at most DISPATCH_BATCH
// a step. Each is admitted at the payer's Tenant first, so a payer over its CI minutes starts
// nothing. The engine reads the workflow files at the commit and its planner says which of them the
// event starts, each with its jobs; those are the runs registered here, and each goes on by its own
// steps from there (ci-step-ops.ts). A dispatch that can't be planned yet is tried again with
// backoff, and fails at DISPATCH_HORIZON_MS. One that starts nothing ends, and nothing shows.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { isBuiltinBot } from "@githost/directory/read";
import { capPerms } from "@githost/lib/claims";
import * as Queue from "@githost/lib/queue";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import { readWorkflows } from "./ci-checkout.ts";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import type * as Decisions from "../decisions/decisions.ts";
import type * as Events from "../events/events.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { canStill } from "../repo/can.ts";
import { pathsAllowed } from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import type * as Plan from "@githost/engine/plan";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiConcurrencyOps from "./ci-concurrency-ops.ts";
import * as CiDefaultSql from "./ci-default-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiTargetOps from "./ci-target-ops.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import { messageOf, readOnly, retryDelay } from "./ci-retry.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as CiSql from "./ci-sql.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";

/**
 * Dispatches planned per step. Each is a Tenant admission, an engine read of its workflow files, a
 * pull's GitHub body named (eventBodyOf) and a planning call; for a fork's pull, whether its author
 * writes here, the loan of its head's packs and whom its held run tells, and for any other, the
 * default branch's files to compare its own with (ownFiles); with one logins read for them all (DISPATCH_COST). Few enough that an alarm has room for a
 * webhook's send beside them; a full batch arms the next step at once.
 */
const DISPATCH_BATCH = 2;
/** The most subrequests a ci/dispatch step makes. */
const DISPATCH_COST = 1 + DISPATCH_BATCH * 7;
/** A dispatch nothing could plan for this long fails. */
const DISPATCH_HORIZON_MS = 6 * 3600_000;
/** What's shown when a commit's workflow files are past what the engine reads. */
const TOO_BIG =
  "The workflow files exceed what githost reads per commit (at most 100 files in .github/workflows, 512 KiB each, 4 MiB in all), so none of them ran. Remove or shrink some and push again.";
/** Where a run that no one file made is shown. */
const WORKFLOWS_DIR = ".github/workflows";
const ZERO_OID = "0".repeat(40);
const OID = /^[0-9a-f]{40}$/;

/**
 * GitHub's `pull_request` action for one of Repo's events on a pull, when it has one: any of them
 * starts the workflows whose `types` name it (opened, synchronize and reopened by default), as on
 * GitHub. The same names its webhooks have (github-shapes' mapping).
 */
function pullActionOf(event: Events.Def): string | undefined {
  if (event.subject.kind !== "pull") return undefined;
  return (
    WebhooksOps.githubEvents(event).find((w) => w.event === "pull_request")
      ?.action ?? undefined
  );
}

/** A title's most characters in a dispatch (the run's display title). */
const MAX_TITLE = 256;

/** How often a run's account is looked up again before it's taken to be gone. */
const NAME_TRIES = 3;

/**
 * The `pull_request` dispatch a pull event asks for, from the pull as it stands (read in the event's
 * transaction), or undefined. A head in another repository (a fork's) is marked `fork`: its jobs get
 * no secrets and read-only tokens, and, when its author can't write here, each run it registers
 * waits for a writer's approval (registerRun's hold).
 */
function pullDispatchFor(
  sql: Repo.Context["sql"],
  repoId: number,
  event: Events.Def,
): Dispatch.Body | undefined {
  const action = pullActionOf(event);
  if (action === undefined) return undefined;
  const number = Number(event.subject.id);
  if (!Number.isSafeInteger(number)) return undefined;
  const row = PullsSql.selectRow(sql, number);
  if (row === undefined) return undefined;
  const fork = row.headRepoId !== repoId;
  if (!OID.test(row.headOid)) return undefined;
  const title = IssuesSql.select(sql, repoId, number)?.title ?? "";
  const short = (r: string) => r.replace(/^refs\/heads\//, "");
  return {
    event: "pull_request",
    sha: row.headOid,
    // GitHub runs pull_request workflows at refs/pull/<n>/merge; githost runs the head, named so.
    ref: "refs/pull/" + String(number) + "/head",
    pr: {
      number,
      baseRef: short(row.baseRef),
      baseSha: OID.test(row.baseOid) ? row.baseOid : ZERO_OID,
      headRef:
        row.topic === null ? short(row.headRef) : Pulls.proposalRef(number),
      action,
      ...(fork ? { fork: true } : {}),
      ...(title === "" ? {} : { title: title.slice(0, MAX_TITLE) }),
    },
  };
}

/**
 * The `pull_request_target` dispatch a pull's `pull_request` dispatch has beside it, when the default
 * branch has a workflow that listens for it with this action, or isn't read yet: the default branch's
 * workflows at its tip, the repository's own run (its secrets, and the token its workflow asks for,
 * read-only without `permissions:`), whoever's pull it is. Its jobs never fetch a fork's head
 * (ci-checkout.ts), and a public repository holds it until an admin allows it (ci-target-ops.ts).
 */
function targetDispatchFor(
  sql: Repo.Context["sql"],
  repo: Pick<Repo.Val, "defaultBranch">,
  pull: Dispatch.Body,
): Dispatch.Body | undefined {
  const { pr } = pull;
  if (pr === undefined) return undefined;
  const ref = "refs/heads/" + repo.defaultBranch;
  const tip = RefsSql.select(sql, ref)?.oid;
  if (tip === undefined || !OID.test(tip)) return undefined;
  if (
    CiDefaultSql.unread(sql, ref) === undefined &&
    CiDefaultSql.listening(sql, "pull_request_target", pr.action ?? null)
      .length === 0
  )
    return undefined;
  return {
    event: "pull_request_target",
    sha: tip,
    ref,
    pr: { ...pr, headSha: pull.sha },
  };
}

/** Whether `body` is a pull_request_target's: the default branch's own run, for a pull. */
const isTarget = (body: Dispatch.Body): boolean =>
  body.event === "pull_request_target";

/** A draft release's types that start no workflow, as on GitHub. */
const DRAFT_QUIET: ReadonlySet<string> = new Set([
  "created",
  "edited",
  "deleted",
]);

/**
 * The `release` dispatches a release event asks for: one for each of GitHub's actions it is
 * (publishing is `published` and then `released` or `prereleased`), each at the release's tag as it
 * stands in the event's transaction, on the commit the tag names. None when the tag isn't there, and
 * none for a draft's created, edited or deleted, as on GitHub. The workflows are the tag commit's.
 */
function releaseDispatchesFor(
  sql: Repo.Context["sql"],
  event: Events.Def,
): Dispatch.Body[] {
  if (event.subject.kind !== "release") return [];
  const tag = event.payload["tag"];
  if (typeof tag !== "string") return [];
  const was = event.payload["was"];
  const draft =
    typeof was === "object" &&
    was !== null &&
    "draft" in was &&
    was.draft === true;
  const ref = "refs/tags/" + tag;
  const at = RefsSql.select(sql, ref);
  const sha = at?.peeled ?? at?.oid;
  if (sha === undefined || !OID.test(sha)) return [];
  return WebhooksOps.githubEvents(event).flatMap((w) =>
    w.event === "release" &&
    w.action !== null &&
    !(draft && DRAFT_QUIET.has(w.action))
      ? [{ event: "release", sha, ref, action: w.action }]
      : [],
  );
}

/** A dispatch's event id: `e<seq>`, and `.<action>` for each of a release event's GitHub actions. */
const EVENT_ID = /^e(\d+)(?:\.[a-z_]+)?$/;

/** The stand-in job of a run waiting for approval: its one check, shown on the pull and the run. */
const APPROVAL_JOB = "(approval)";

/**
 * Whose approval dispatch `d`'s runs wait on: the pull's author, as it opened it, for a fork's pull
 * dispatch that isn't a re-run (a re-run or an approval is a writer's own act), else null. Whether
 * they can write here is asked (writesHere); nothing is asked for any other dispatch.
 */
function forkAuthorOf(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
): Acts.Def | null {
  const { pr } = d.body;
  // pull_request_target's runs are the repository's own: no approval, as on GitHub.
  if (pr?.fork !== true || d.body.rerun !== undefined || isTarget(d.body))
    return null;
  return ActsSql.select(sql, PullsSql.selectAct(sql, pr.number));
}

/** Which of a commit's workflow files run as the repository's own, with its secrets. */
interface Own {
  readonly paths: ReadonlySet<string>;
  /** A proposal's: it changes something whoever pushed it may not, so none of its files does. */
  readonly outside: boolean;
}

/**
 * The act that put `body`'s commit on the ref it runs at: a proposal's push, else the ref's; nobody's
 * when none is recorded there. Never who started the run: starting one doesn't vouch for its commit.
 */
function broughtBy(sql: Repo.Context["sql"], body: Dispatch.Body): Acts.Def {
  const { pr, sha } = body;
  if (pr !== undefined && pr.headRef === Pulls.proposalRef(pr.number))
    return PullsSql.selectHeadAct(sql, pr.number, sha) ?? Acts.nobody;
  const ref =
    pr === undefined || isTarget(body) ? body.ref : "refs/heads/" + pr.headRef;
  const pushed = RefsSql.selectPushAct(sql, ref, sha);
  if (pushed !== undefined) return pushed;
  // An annotated tag's log names the tag, and the run its commit.
  return RefsSql.select(sql, ref)?.peeled === sha
    ? RefsSql.lastMover(sql, ref)
    : Acts.nobody;
}

/**
 * What it takes to say which of `body`'s workflow files are the repository's own (ownFiles): null when
 * all of them are, or none, without asking. A fork's are never; the default branch's at its tip are,
 * and so are a merge queue group's, whose every change its enqueuer could land.
 */
interface Judged {
  readonly all: boolean;
  readonly may: (path: string) => boolean;
  /** It's a proposal, which a push limited to some folders isn't refused for leaving. */
  readonly beyond: boolean;
}

function judgedBy(context: Repo.Context, body: Dispatch.Body): Judged | null {
  const { sql, entity } = context;
  if (body.pr?.fork === true && !isTarget(body)) return null;
  const tip = RefsSql.select(sql, "refs/heads/" + entity.defaultBranch)?.oid;
  const act = broughtBy(sql, body);
  const scopes = Acts.pathScopesOf(act);
  return {
    all: body.sha === tip || CiDispatchSql.isGroupRef(body.ref),
    may: (path) => pathsAllowed(scopes, [path], true).ok,
    beyond:
      act.credential.paths.length > 0 &&
      body.pr?.headRef === Pulls.proposalRef(body.pr?.number ?? 0),
  };
}

/**
 * Which of `files` run with the repository's secrets: each that's the same as the default branch's
 * now, or that whoever pushed the commit could have changed, with the credential they pushed it with
 * (its act). So a push is never refused for a workflow file it holds, and one can't read a secret
 * through a file its pusher couldn't write, however it came to be there: an old commit of the default
 * branch, or one in the middle of someone's push. A proposal by someone held to some folders may
 * change files outside them, which its jobs would run: then none does. At most 1 subrequest, the
 * default branch's files, when there's one to compare.
 */
async function ownFiles(
  context: Repo.Context,
  judged: Judged | null,
  files: Dispatch.Workflows["files"],
  changed: readonly string[] | null,
): Promise<Own> {
  if (judged === null) return { paths: new Set(), outside: false };
  const { may } = judged;
  if (judged.all || (!judged.beyond && files.every((f) => may(f.path))))
    return { paths: new Set(files.map((f) => f.path)), outside: false };
  const ref = "refs/heads/" + context.entity.defaultBranch;
  const tip = RefsSql.select(context.sql, ref)?.oid;
  const found =
    tip === undefined
      ? undefined
      : await readWorkflows<Dispatch.Workflows>(context, {
          event: "push",
          sha: tip,
          ref,
        });
  if (found?.ok === false && found.status !== 404)
    throw new Error("the default branch's workflows couldn't be read");
  const main = new Map(
    found?.ok === true ? found.value.files.map((f) => [f.path, f.content]) : [],
  );
  const same = new Set(
    files.filter((f) => main.get(f.path) === f.content).map((f) => f.path),
  );
  if (
    judged.beyond &&
    (changed === null || changed.some((p) => !may(p) && !same.has(p)))
  )
    return { paths: new Set(), outside: true };
  return {
    paths: new Set(
      files.filter((f) => same.has(f.path) || may(f.path)).map((f) => f.path),
    ),
    outside: false,
  };
}

/**
 * Why a run of `path` gets no secrets and a read-only token, in a sentence for its page; null when it
 * has the secrets and the token its workflow asks for. The one place this is settled, once for each
 * registration.
 *
 * `run`: the run it starts again, if any. One that needed approval stays as it was approved, without
 * secrets: its approver was told so.
 */
function noSecretsWhy(
  body: Dispatch.Body,
  path: string,
  own: Own,
  run: Pick<Ci.RunVal, "approved"> | undefined,
): string | null {
  if (body.pr?.fork === true && !isTarget(body))
    return "Pull request #" + String(body.pr.number) + " comes from a fork";
  if (run !== undefined && run.approved !== null)
    return "This run needed approval to start";
  if (own.paths.has(path)) return null;
  return own.outside
    ? "This proposal changes files whoever pushed it may not"
    : "Its workflow file isn't the default branch's, and whoever pushed the commit may not change workflows";
}

/** The dispatch an event asks for, or undefined when it can't start a workflow. Pure. */
function dispatchFor(event: Events.Def): Dispatch.Body | undefined {
  if (event.type !== "refs.pushed") return undefined;
  const p = event.payload;
  const ref = typeof p.ref === "string" ? p.ref : "";
  const after = typeof p.new === "string" ? p.new : "";
  // Branches and tags only (not refs/pull, refs/for, the merge queue's own refs); deletions run nothing.
  if (!/^refs\/(heads|tags)\//.test(ref)) return undefined;
  // The queue's own refs start theirs where the group is built (groupBuilt), not by an event.
  if (CiDispatchSql.isGroupRef(ref)) return undefined;
  if (!OID.test(after) || after === ZERO_OID) return undefined;
  // Past the push's first MAX_PUSH_WORKFLOWS refs (git-receive.ts pushFanout): an event, no run.
  if (p.workflowsSkipped === true) return undefined;
  // An issue or a comment githost wrote as a commit (Refs.Write.as): not a push to run for.
  if (p.as === "issue") return undefined;
  // A new ref has no `before`, as the runner reads it (github.event.before is then the zero oid).
  return typeof p.old === "string" && OID.test(p.old) && p.old !== ZERO_OID
    ? { event: "push", sha: after, ref, before: p.old }
    : { event: "push", sha: after, ref };
}

/**
 * Record the dispatch `event` asks for, if any, and arm ci/dispatch for now. Inside the transaction
 * that records the event (events/record.ts): local and synchronous. An event made for no one starts
 * nothing (no one to run it as).
 */
function recordDispatch(
  context: Pick<Repo.Context, "sql">,
  repo: Pick<Repo.Val, "repoId" | "defaultBranch">,
  event: Events.Def & { readonly seq: number },
  by: Events.By,
  now: number,
): void {
  // What a job's own token does starts no run, as on GitHub: a workflow can't set itself off;
  // nor does what a repository's mods do.
  if (event.actor === null || isBuiltinBot(event.actor.accountId)) return;
  const eventId = "e" + String(event.seq);
  const pull = pullDispatchFor(context.sql, repo.repoId, event);
  const target =
    pull === undefined ? undefined : targetDispatchFor(context.sql, repo, pull);
  const one = dispatchFor(event) ?? pull;
  const asked =
    one !== undefined
      ? [
          { eventId, body: one },
          ...(target === undefined
            ? []
            : [{ eventId: eventId + "." + target.event, body: target }]),
        ]
      : releaseDispatchesFor(context.sql, event).map((body) => ({
          eventId: eventId + "." + (body.action ?? ""),
          body,
        }));
  let made = false;
  for (const { eventId: id, body } of asked)
    made =
      CiDispatchSql.insert(
        context.sql,
        {
          dispatchId: crypto.randomUUID(),
          eventId: id,
          body,
          actorId: event.actor.accountId,
          actorOwnerId: event.actor.ownerId,
          act: by.act,
        },
        now,
        now,
      ) || made;
  if (made) armDispatch(context.sql, now);
}

/** A merge queue group: what its CI runs on. */
interface Group {
  /** Its ref, refs/heads/gh-readonly-queue/…. */
  readonly ref: string;
  readonly head: Repo.Oid;
  /** The full ref it lands on, and the commit it was built on (the tip, or the group ahead). */
  readonly baseRef: string;
  readonly baseSha: Repo.Oid;
}

/**
 * The merge queue built `group` (MergeQueueOps.built, in its transaction): its CI starts, as GitHub's
 * does, as its enqueuer. `push` for workflows that run on every branch, and `merge_group`
 * (checks_requested) for those that ask for it. Made here and not from a refs.pushed event: the
 * queue's refs have none, so the feed and the `push` webhook never show them.
 */
function groupBuilt(
  sql: Repo.Context["sql"],
  group: Group,
  by: Acts.Val,
  now: number,
): void {
  const at = { sha: group.head, ref: group.ref };
  const bodies: readonly Dispatch.Body[] = [
    { event: "push", ...at },
    {
      event: "merge_group",
      ...at,
      mergeGroup: { baseRef: group.baseRef, baseSha: group.baseSha },
    },
  ];
  for (const body of bodies)
    CiDispatchSql.insert(
      sql,
      {
        dispatchId: crypto.randomUUID(),
        eventId: null,
        body,
        actorId: by.accountId,
        actorOwnerId: by.ownerId,
        act: by.id,
      },
      now,
      now,
    );
  armDispatch(sql, now);
}

/** Why a dispatch ended with no run: nothing in it starts. */
const NOTHING_STARTS = "None of the commit's workflows start on this event";

/** Why a group's CI ended early. */
const GROUP_GONE =
  "its merge queue group is gone: rebuilt, removed from the queue, or merged";

/**
 * The group at `ref` is gone (rebuilt, removed or landed), in the transaction that drops its ref:
 * what it started ends cancelled. A dispatch not planned yet ends here; its runs are cancelled as a
 * person would (ci-cancel-ops.ts). SQL only, over the group's dispatches.
 */
function groupGone(access: Repo.ContextAccess, ref: string, now: number): void {
  const { sql } = access.context;
  for (const d of CiDispatchSql.selectGroup(sql, ref)) {
    if (d.state === "pending") {
      CiDispatchSql.markEnded(sql, d, "cancelled", GROUP_GONE);
      WatchesOnceArm.dispatchMoved(sql, d.body);
      continue;
    }
    for (const runId of CiDispatchSql.selectOpenRuns(sql, d))
      CiCancelOps.cancelRun(access, runId, now, { kind: "group" });
  }
}

/**
 * Whether dispatch `d` is for a merge group whose ref no longer holds the commit it runs. Not a
 * re-run: someone asked for that one, whatever became of the group.
 */
function groupIsGone(sql: Repo.Context["sql"], d: Dispatch.Val): boolean {
  return (
    d.body.rerun === undefined &&
    CiDispatchSql.isGroupRef(d.body.ref) &&
    RefsSql.select(sql, d.body.ref)?.oid !== d.body.sha
  );
}

/** Queue ci/dispatch for `due`, in place of any waiting, unless one is queued for no later. */
function armDispatch(sql: Repo.Context["sql"], due: number): void {
  if (CiDispatchSql.arm(sql, due))
    QueueSql.replace(
      sql,
      { type: "ci/dispatch" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

/**
 * One ci/dispatch step: plan what's due, at most DISPATCH_BATCH, and arm the next. Subrequests: one
 * directory read for the logins, then each dispatch's own (planOne).
 */
async function sendDue(context: Repo.Context, now: number): Promise<void> {
  const { sql, ports, storage } = context;
  // Only the message the mark names goes on. Arming replaces the one waiting, but not one that threw
  // and is held: that one ends here if a sooner step has run since.
  const armed = CiDispatchSql.selectArmed(sql);
  if (armed !== null && armed > now) return;
  const due = storage.transactionSync(() => {
    CiDispatchSql.disarm(sql);
    return CiDispatchSql.selectDue(sql, now, DISPATCH_BATCH);
  });
  const live: Dispatch.Val[] = [];
  for (const d of due) {
    if (d.createdAt <= now - DISPATCH_HORIZON_MS)
      CiDispatchSql.markEnded(
        sql,
        d,
        "failed",
        "It couldn't be started in 6 hours" +
          (d.error !== null ? " (last: " + d.error + ")" : ""),
      );
    else if (d.actorId === null)
      CiDispatchSql.markEnded(sql, d, "failed", "No one to run it as");
    else live.push(d);
  }
  if (live.length > 0) {
    const repo = context.entity;
    const ids = new Set([repo.ownerId]);
    for (const d of live) if (d.actorId !== null) ids.add(d.actorId);
    let logins: ReadonlyMap<number, string> | undefined;
    try {
      logins = await ports.directory.logins([...ids]);
    } catch (error) {
      for (const d of live) retry(sql, d, now, "logins: " + messageOf(error));
    }
    if (logins !== undefined)
      for (const d of live) {
        const owner = logins.get(repo.ownerId);
        const actor = d.actorId === null ? undefined : logins.get(d.actorId);
        // The directory answered and doesn't know them: a moment's lag, or an account that's gone.
        if (
          owner !== undefined &&
          actor === undefined &&
          d.tries >= NAME_TRIES
        ) {
          CiDispatchSql.markEnded(
            sql,
            d,
            "failed",
            "The account it would run as doesn't exist",
          );
          continue;
        }
        if (owner === undefined || actor === undefined) {
          retry(
            sql,
            d,
            now,
            "the repository's owner or the run's actor has no login",
          );
          continue;
        }
        try {
          await planOne(
            context,
            d,
            { repo: owner + "/" + repo.name, actor },
            now,
          );
        } catch (error) {
          retry(sql, d, now, messageOf(error));
        }
      }
  }
  storage.transactionSync(() => {
    // One refused, failed, or found to start nothing records no event: its watchers look again.
    for (const d of due) WatchesOnceArm.dispatchMoved(sql, d.body);
    const next = CiDispatchSql.selectNextDue(sql);
    if (next !== null) armDispatch(sql, Math.max(next, now));
  });
}

/**
 * A pull's or a release's dispatch's `github.event`: GitHub's `pull_request` or `release` body for
 * the event that made it, as its webhook has it (a pull's `merged`, `label`, `labels`, `draft`; the
 * release with its assets), shaped when it's planned. The planner still judges its workflows' `types`
 * against the action. Undefined for any other dispatch, a re-run, or an event no longer kept: the
 * planner then makes the short body it always has. 1 subrequest, the names.
 */
async function eventBodyOf(
  context: Repo.Context,
  d: Dispatch.Val,
): Promise<Record<string, unknown> | undefined> {
  // pull_request_target's body is its pull_request's, as GitHub's.
  const event = isTarget(d.body) ? "pull_request" : d.body.event;
  const action =
    event === "pull_request"
      ? d.body.pr?.action
      : event === "release"
        ? d.body.action
        : undefined;
  const seq = EVENT_ID.exec(d.eventId ?? "")?.[1];
  if (
    action === undefined ||
    d.body.rerun !== undefined ||
    d.body.payload !== undefined ||
    seq === undefined
  )
    return undefined;
  const access = { context, claims: undefined, iss: undefined };
  const ev = WebhooksOps.eventAt(access, Number(seq));
  if (ev === null) return undefined;
  return eventBody(access, ev, WebhooksOps.eventFacts(ev), { event, action });
}

/**
 * Plan one dispatch and register its runs. Subrequests, at most six: the Tenant's admission, for a
 * fork's pull whether its author writes here and the loan of its head's packs, the engine's read of
 * the workflow files, for any other the default branch's (ownFiles), a pull's or release's GitHub body named
 * (eventBodyOf), and the planner. A throw is tried
 * again later.
 */
async function planOne(
  context: Repo.Context,
  d: Dispatch.Val,
  names: { readonly repo: string; readonly actor: string },
  now: number,
): Promise<void> {
  const { sql, ports } = context;
  const { repoId, tenantId } = context.entity;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const admitted = await ports.tenant.admitCi(tenantId, { repoId });
  const author = admitted.ok ? forkAuthorOf(sql, d) : null;
  const forkWaits = author !== null && !(await writesHere(access, author));
  const asks = judgedBy(context, d.body);
  const found = await readWorkflows<Dispatch.Workflows>(context, d.body, {
    ...sinceOf(d.body),
    // What a proposal changes is asked whether a file's filters want it or not.
    ...(asks?.beyond === true ? { changes: true } : {}),
  });
  // Refused, it's never silent: each run it would have started shows, failed, saying why. Their
  // workflows are read and planned as for one admitted, and again on the next try when they can't be.
  if (!found.ok && !admitted.ok)
    throw new Error("the commit's workflows couldn't be read");
  if (!found.ok) {
    CiDispatchSql.markEnded(
      sql,
      d,
      "failed",
      "The commit's workflow files can't be read: " + found.message,
    );
    return;
  }
  const { files, truncated, head, changed } = found.value;
  // A run started by hand names its one workflow, whose `on:` says whether it may be; a re-run's
  // starts whatever it says, and so do those an event judged here named (ci-default-ops.ts). A
  // disabled workflow starts nothing, a re-run's aside.
  const named = d.body.workflow;
  const judged = d.body.workflows;
  const off =
    d.body.rerun === undefined ? CiRunsSql.disabledPaths(sql) : new Set();
  const asked = files.filter(
    (f) =>
      (named === undefined || f.path === named) &&
      (judged === undefined || judged.includes(f.path)) &&
      !off.has(f.path),
  );
  const own = await ownFiles(context, asks, admitted.ok ? asked : [], changed);
  let runs: readonly Plan.Run[];
  let others: Plan.Started["others"] = [];
  if (truncated) runs = [cantRun(WORKFLOWS_DIR, TOO_BIG)];
  else if (asked.length === 0) runs = [];
  else {
    const payload = d.body.payload ?? (await eventBodyOf(context, d));
    const answer = await ports.planner.start({
      files: asked,
      event: {
        repo: names.repo,
        event: d.body.event,
        sha: d.body.sha,
        ref: d.body.ref,
        before: d.body.before,
        actor: names.actor,
        pr: d.body.pr,
        action: d.body.action,
        mergeGroup: d.body.mergeGroup,
        inputs: d.body.inputs,
        payload: payload as Plan.Event["payload"],
        vars: CiSecretsOps.varsOf(context),
        runAttempt: attemptOf(sql, repoId, d.body),
        serverUrl: context.env.PUBLIC_ORIGIN.replace(/\/+$/, ""),
        defaultBranch: context.entity.defaultBranch,
      },
      commit: head,
      ...(d.body.rerun !== undefined && named !== undefined
        ? { only: [named] }
        : judged !== undefined
          ? { only: judged }
          : {}),
      changedRead: true,
      changed,
    });
    // A push to the default branch lists its other workflows too, as GitHub does, so one that only
    // runs by hand can be found before it has.
    if (
      d.body.event === "push" &&
      d.body.ref === "refs/heads/" + context.entity.defaultBranch
    )
      others = answer.ok?.others ?? [];
    runs = answer.ok?.runs ?? [
      cantRun(named ?? WORKFLOWS_DIR, answer.error ?? "It can't be planned"),
    ];
  }
  // Held in a public repository until an admin allows it: each run shows, failed, saying how.
  const held = isTarget(d.body) ? CiTargetOps.heldWhy(context) : null;
  if (held !== null) runs = runs.map((r) => ({ ...r, error: r.error ?? held }));
  const approvers =
    admitted.ok &&
    runs.length > 0 &&
    d.actorId !== null &&
    d.body.rerun === undefined &&
    forkWaits
      ? await ports.tenant.approvers(
          tenantId,
          repoId,
          authorOf(sql, d.body, {
            accountId: d.actorId,
            ownerId: d.actorOwnerId,
          }).accountId,
        )
      : [];
  const sources = new Map(files.map((f) => [f.path, f.content]));
  const at = Math.max(now, Date.now());
  context.storage.transactionSync(() => {
    for (const f of others) CiRunsSql.registerWorkflow(sql, repoId, f, at);
    // Cancelled while it was planned: a merge group that went.
    if (CiDispatchSql.select(sql, d)?.state !== "pending") return;
    if (groupIsGone(sql, d)) {
      CiDispatchSql.markEnded(sql, d, "cancelled", GROUP_GONE);
      return;
    }
    if (!admitted.ok) {
      const why = overLimitWords(admitted);
      for (const r of runs) {
        const run = insertQueued(
          context,
          d,
          { path: r.path, name: CiJobsOps.clip(r.name) },
          at,
        );
        if (run !== undefined)
          CiJobsOps.failRun(
            access,
            run.runId,
            { title: "Not started: CI minutes used up", why },
            at,
          );
      }
      CiDispatchSql.markEnded(sql, d, "refused", why);
      return;
    }
    const made = runs.filter((r) =>
      registerRun(
        access,
        d,
        r,
        sources.get(r.path) ?? "",
        own,
        { forkWaits, approvers },
        at,
      ),
    );
    if (made.length > 0) CiDispatchSql.markSent(sql, d, at);
    else CiDispatchSql.markEnded(sql, d, "cancelled", NOTHING_STARTS);
  });
}

/** Which attempt of its run this dispatch makes: a re-run's next, else the first. */
function attemptOf(
  sql: Repo.Context["sql"],
  repoId: number,
  { rerun }: Dispatch.Body,
): number {
  return rerun === undefined
    ? 1
    : (CiRunsSql.selectRun(sql, repoId, rerun.runId)?.attempt ?? 0) + 1;
}

/** What a run is made of when its file, or every file together, can't be planned. */
const cantRun = (path: string, error: string): Plan.Run => ({
  path,
  name: path,
  error,
  github: {},
  inputs: {},
  jobs: [],
});

/** What the event changed is counted from: the push's old tip, or where a pull left its base. */
function sinceOf(body: Dispatch.Body): {
  readonly since?: string;
  readonly fork_point?: boolean;
} {
  if (body.pr !== undefined)
    return { since: body.pr.baseSha, fork_point: true };
  const since = body.mergeGroup?.baseSha ?? body.before;
  return since === undefined ? {} : { since };
}

/**
 * Whether a fork pull's author may write this repository's contents (can.ts canStill), its agent
 * chain capping it as a seal's would: a refusal is a no.
 */
async function writesHere(
  access: Repo.ContextAccess,
  author: Acts.Def,
): Promise<boolean> {
  try {
    await canStill(access, author, "contents:write");
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return false;
    throw e;
  }
}

/** A branch's name from its ref; null for anything else (a tag, a pull's ref). */
function branchOf(ref: string): string | null {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/**
 * A dispatch's run's head_branch: a push's branch, a pull's head branch (pull_request_target's is
 * the default branch it runs), or a tag's name for a run of a tag (a tag push's or a release's), as
 * GitHub's names it; else none.
 */
function headBranchOf(body: Dispatch.Body): string | null {
  if (body.pr !== undefined && !isTarget(body)) return body.pr.headRef;
  const named = /^refs\/(?:heads|tags)\/(.+)$/.exec(body.ref);
  return named?.[1] ?? null;
}

/**
 * A run as planned, its id and number where the planner, which plans before there are any, left its
 * marks (crates/workflow plan.rs RUN_ID, RUN_NUMBER): in its group, its jobs' names and matrices, and
 * its `github`. So `group: ${{ github.run_id }}` is a group of the run's own.
 */
function withRun(planned: Plan.Run, run: Ci.RunVal): Plan.Run {
  return JSON.parse(
    JSON.stringify(planned)
      .replaceAll("\u{e000}run_id\u{e000}", String(run.runId))
      .replaceAll("\u{e000}run_number\u{e000}", String(run.runNumber)),
  ) as Plan.Run;
}

/**
 * One of a dispatch's workflows starts: its run and its jobs, queued, with what the run goes on with
 * (ci_plans), in the dispatch's transaction. A re-run's is its run's next attempt. Whether there's
 * a run: a disabled workflow starts none.
 */
function registerRun(
  access: Repo.ContextAccess,
  d: Dispatch.Val,
  answer: Plan.Run,
  source: string,
  own: Own,
  approval: {
    readonly forkWaits: boolean;
    readonly approvers: readonly Repo.AccountId[];
  },
  now: number,
): boolean {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  if (d.actorId === null) return false;
  const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
  const { rerun } = d.body;
  const last =
    rerun === undefined
      ? undefined
      : CiRunsSql.selectRun(sql, repoId, rerun.runId);
  if (rerun !== undefined && last === undefined) return false;
  const noSecrets = noSecretsWhy(d.body, answer.path, own, last);
  const trusted = noSecrets === null;
  let run: Ci.RunVal;
  if (last === undefined) {
    const workflow = CiRunsSql.registerWorkflow(
      sql,
      repoId,
      { path: answer.path, name: CiJobsOps.clip(answer.name) },
      now,
    );
    if (workflow.state !== "active") return false;
    run = CiRunsSql.insertRun(
      sql,
      repoId,
      {
        workflowId: workflow.workflowId,
        title:
          d.body.pr?.title ??
          d.body.headTitle ??
          (answer.title === undefined ? null : CiJobsOps.clip(answer.title)),
        event: d.body.event,
        headOid: d.body.sha,
        headBranch: headBranchOf(d.body),
        actor,
        triggeringActor: actor,
        status: "queued",
        pulls: d.body.pr === undefined ? [] : [d.body.pr.number],
        act: d.act,
        noSecrets,
      },
      now,
    );
  } else {
    const attempt = last.attempt + 1;
    CiRunsSql.startAttempt(
      sql,
      last.runId,
      attempt,
      { by: actor, act: d.act, noSecrets },
      now,
    );
    run = {
      ...last,
      noSecrets,
      attempt,
      triggeringActor: actor,
      status: "queued",
      conclusion: null,
      cancelRequested: false,
    };
  }
  const { runId, attempt } = run;
  const planned = withRun(answer, run);
  CiDispatchSql.insertRegistration(sql, d, planned.path, runId, attempt, now);
  // A fork's waits unless its author writes here. A re-run doesn't: it's an approval, or follows one.
  if (last === undefined && approval.forkWaits) {
    holdRun(access, run, d.body, approval.approvers, now);
    return true;
  }
  CiJobsOps.recordRequested(context, run, now);
  const group = planned.concurrency;
  const error =
    planned.error ??
    (planned.jobs.length > CiJobsOps.MAX_JOBS
      ? "It has more than " + String(CiJobsOps.MAX_JOBS) + " jobs"
      : group === undefined
        ? null
        : CiConcurrencyOps.wrongGroup(group));
  if (error !== null) {
    CiJobsOps.failRun(access, runId, { title: "Not started", why: error }, now);
    return true;
  }
  const place =
    group === undefined || group.group.trim() === ""
      ? "running"
      : CiConcurrencyOps.acquire(
          access,
          { kind: "run", id: runId },
          runId,
          group,
          now,
        );
  CiPlansSql.putRun(sql, {
    runId,
    attempt,
    path: planned.path,
    source,
    github: isRecord(planned.github) ? planned.github : {},
    inputs: planned.inputs,
    // The branch a job's checkout stays on: a tag's, or a pull's, is checked out detached.
    branch:
      d.body.pr === undefined || isTarget(d.body) ? branchOf(d.body.ref) : null,
    trusted,
    held: place === "pending",
  });
  if (last === undefined)
    for (const job of planned.jobs)
      insertJob(
        context,
        run,
        { job, needs: keysOf(planned.jobs, job) },
        trusted,
        now,
      );
  else {
    // The approval it follows is over: its stand-in no longer stands for the commit's checks.
    const standIn = CiRunsSql.selectJobs(
      sql,
      context.entity.repoId,
      runId,
      last.attempt,
      0,
      2,
    );
    if (awaitsApproval(last, standIn))
      for (const check of standIn)
        CiSql.withdrawLatest(sql, check, APPROVAL_JOB);
    insertRerunJobs(
      context,
      run,
      last,
      planned.jobs,
      rerun?.jobs,
      trusted,
      now,
    );
  }
  CiPlansSql.armStep(sql, runId, now);
  return true;
}

const isRecord = (v: Plan.Json): v is Plan.JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The keys of the jobs `job` needs: every one of a matrix's. */
const keysOf = (jobs: readonly Plan.Job[], job: Plan.Job): readonly string[] =>
  jobs.filter((j) => job.needs.includes(j.id)).map((j) => j.key);

/** A job to make: what it needs, by key, and the result it carries over when it doesn't run again. */
interface NewJob {
  readonly job: Plan.Job;
  readonly needs: readonly string[];
  readonly carried?: {
    readonly check: Ci.CheckVal;
    readonly plan: Plans.Job | undefined;
  };
}

/** One job of `run`, queued, or over with the result it carries, and its plan. */
function insertJob(
  context: Repo.Context,
  run: Ci.RunVal,
  { job, needs, carried }: NewJob,
  trusted: boolean,
  now: number,
): void {
  const { sql } = context;
  const perms = capPerms(job.permissions);
  const check = CiSql.insertCheck(
    sql,
    context.entity.repoId,
    {
      kind: "job",
      headOid: run.headOid,
      headBranch: run.headBranch,
      name: CiJobsOps.clip(job.name),
      creator: run.triggeringActor,
      status: carried === undefined ? "queued" : "completed",
      conclusion: carried?.check.conclusion ?? null,
      detailsUrl: null,
      externalId: null,
      startedAt: carried?.check.startedAt ?? null,
      completedAt:
        carried === undefined ? null : (carried.check.completedAt ?? now),
      output: null,
      job: {
        runId: run.runId,
        suiteId: run.suiteId,
        attempt: run.attempt,
        key: job.key,
        needs,
        perms: trusted ? perms : readOnly(perms),
      },
    },
    now,
  );
  CiPlansSql.putJob(sql, {
    jobId: check.checkId,
    runId: run.runId,
    fileId: job.id,
    matrix: job.matrix,
    strategy: job.strategy,
    late: job.late,
    phase: carried === undefined ? "waiting" : "over",
    continues: carried?.plan?.continues ?? false,
    outputs: carried?.plan?.outputs ?? {},
  });
  if (carried === undefined) CiJobsOps.recordQueued(context, run, check, now);
  else CiRunsSql.carryJobLog(sql, check.checkId, carried.check.checkId);
}

/**
 * A re-run's jobs. With `asked` (keys of the last attempt's jobs), those run again and so does every
 * job that needs one; the rest carry their last result and outputs over. Without, all run again.
 * A matrix that was worked out from a job that isn't run again is as it was last time.
 */
function insertRerunJobs(
  context: Repo.Context,
  run: Ci.RunVal,
  last: Ci.RunVal,
  planned: readonly Plan.Job[],
  asked: readonly string[] | undefined,
  trusted: boolean,
  now: number,
): void {
  const { sql, entity } = context;
  const plans = new Map(
    CiPlansSql.selectJobs(sql, run.runId).map((p) => [p.jobId, p]),
  );
  const before = CiRunsSql.selectJobs(
    sql,
    entity.repoId,
    run.runId,
    last.attempt,
    0,
    CiJobsOps.MAX_JOBS,
  ).map((check) => ({ check, plan: plans.get(check.checkId) }));
  const keys = new Set(asked);
  /** The file's jobs one of whose own was asked for, then those that need one, until none is added. */
  const again = new Set([
    ...planned.filter((j) => keys.has(j.key)).map((j) => j.id),
    ...before.flatMap(({ check, plan }) =>
      plan !== undefined && keys.has(check.key ?? "") ? [plan.fileId] : [],
    ),
  ]);
  const after = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const j of planned)
      if (
        !after.has(j.id) &&
        j.needs.some((n) => again.has(n) || after.has(n))
      ) {
        after.add(j.id);
        grew = true;
      }
  }
  const jobs = planned.flatMap((j): Plan.Job[] => {
    if (!j.late || asked === undefined || after.has(j.id)) return [j];
    const made = before.flatMap(({ check, plan }) =>
      plan !== undefined && plan.fileId === j.id && !plan.late
        ? [
            {
              ...j,
              key: check.key ?? j.key,
              name: check.name,
              matrix: plan.matrix,
              strategy: plan.strategy,
              late: false,
            },
          ]
        : [],
    );
    return made.length === 0 ? [j] : made;
  });
  for (const job of jobs) {
    const carried =
      asked === undefined || after.has(job.id) || keys.has(job.key)
        ? undefined
        : before.find(({ check }) => check.key === job.key);
    insertJob(
      context,
      run,
      {
        job,
        needs: keysOf(jobs, job),
        ...(carried === undefined ? {} : { carried }),
      },
      trusted,
      now,
    );
  }
}

/** Whether `run`'s latest attempt is a hold: its one job the approval stand-in, action_required. */
function awaitsApproval(
  run: { readonly conclusion: string | null },
  jobs: readonly { readonly key: string | null }[],
): boolean {
  return (
    run.conclusion === "action_required" &&
    jobs.length > 0 &&
    jobs.every((j) => j.key === APPROVAL_JOB)
  );
}

/**
 * A run of a fork's pull whose author can't write here waits for a writer's approval: no jobs, nothing
 * started.
 * One stand-in check ("Approval required", completed, action_required) shows it on the pull and the
 * run; the run reads completed and action_required; and the owner is asked (a run_approval
 * decision). Approving it (CiControlOps.approve) makes its next attempt, through a re-run dispatch.
 */
function holdRun(
  access: Repo.ContextAccess,
  run: Ci.RunVal,
  body: Dispatch.Body,
  approvers: readonly Repo.AccountId[],
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  CiSql.insertCheck(
    sql,
    repoId,
    {
      kind: "job",
      headOid: run.headOid,
      headBranch: run.headBranch,
      name: "Approval required",
      creator: run.actor,
      status: "completed",
      conclusion: "action_required",
      detailsUrl: null,
      externalId: null,
      startedAt: now,
      completedAt: now,
      output: {
        title: "This run needs approval and hasn't started",
        summary:
          "Pull request #" +
          String(body.pr?.number) +
          " comes from a fork, and its author can't write to this repository." +
          " The run starts once someone who can write the whole repository approves it: Approve and run on its page or the pull request" +
          ", or POST /repos/{owner}/{repo}/actions/runs/" +
          String(run.runId) +
          "/approve.",
        text: null,
        annotations: 0,
        annotationsDropped: 0,
      },
      job: {
        runId: run.runId,
        suiteId: run.suiteId,
        attempt: 1,
        key: APPROVAL_JOB,
        needs: [],
        perms: null,
      },
    },
    now,
  );
  CiRunsSql.updateRunState(
    sql,
    run.runId,
    { status: "completed", conclusion: "action_required" },
    now,
  );
  CiRunsSql.setApprovers(sql, run.runId, approvers);
  CiJobsOps.recordRequested(
    context,
    { ...run, status: "completed", conclusion: "action_required" },
    now,
    { approvers, ...askedOn(sql, body, run) },
  );
  DecisionsOps.askRunApproval(
    access,
    { id: run.runId, title: run.title ?? run.workflowPath },
    changeOf(sql, body, run),
    context.entity.ownerId,
    now,
  );
}

/** What the approval of a run is asked on: its pull request, or the run itself. */
function askedOn(
  sql: Repo.Context["sql"],
  body: Dispatch.Body,
  run: Pick<Ci.RunVal, "title" | "workflowPath">,
): { readonly pull: number | null; readonly title: string } {
  const issue =
    body.pr === undefined
      ? undefined
      : IssuesSql.selectRow(sql, body.pr.number);
  return issue === undefined
    ? { pull: null, title: run.title ?? run.workflowPath }
    : { pull: issue.number, title: issue.title };
}

/** Whose change a run is of: its pull request's author, or else `actor`, who started it. */
function authorOf(
  sql: Repo.Context["sql"],
  { pr }: Pick<Dispatch.Body, "pr">,
  actor: Ci.RunVal["actor"],
): Ci.RunVal["actor"] {
  const issue =
    pr === undefined ? undefined : IssuesSql.selectRow(sql, pr.number);
  return issue === undefined
    ? actor
    : { accountId: issue.authorId, ownerId: issue.authorOwnerId };
}

/**
 * What an approval of a held run is about: the branch the pull request is for, who asks for it, and
 * whose change it is, who can't approve it: the pull request's author, both.
 */
function changeOf(
  sql: Repo.Context["sql"],
  { pr }: Dispatch.Body,
  run: Pick<Ci.RunVal, "actor" | "runId">,
): Decisions.RunChange {
  const author = authorOf(sql, { pr }, run.actor);
  return {
    ref:
      pr === undefined
        ? null
        : (PullsSql.selectRow(sql, pr.number)?.baseRef ?? null),
    askedBy: author,
    act: ActsSql.select(sql, CiRunsSql.selectAct(sql, run.runId)),
    author,
  };
}

/**
 * A queued run of `workflow`, with no jobs, as the dispatch `d` would make it: for one that can't
 * start, to say why (ci-default-ops.ts). Undefined for one made for no one, or a disabled workflow.
 */
function insertQueued(
  context: Repo.Context,
  d: Pick<Dispatch.Def, "body" | "actorId" | "actorOwnerId" | "act">,
  workflow: { readonly path: string; readonly name: string | null },
  now: number,
): Ci.RunVal | undefined {
  const { sql } = context;
  const { repoId } = context.entity;
  if (d.actorId === null) return undefined;
  const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
  const { workflowId, state } = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    { path: workflow.path, name: workflow.name ?? workflow.path },
    now,
  );
  if (state !== "active") return undefined;
  return CiRunsSql.insertRun(
    sql,
    repoId,
    {
      workflowId,
      title: d.body.pr?.title ?? d.body.headTitle ?? null,
      event: d.body.event,
      headOid: d.body.sha,
      headBranch: headBranchOf(d.body),
      actor,
      triggeringActor: actor,
      status: "queued",
      pulls: d.body.pr === undefined ? [] : [d.body.pr.number],
      act: d.act,
      noSecrets: null,
    },
    now,
  );
}

function retry(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
  now: number,
  error: string,
): void {
  CiDispatchSql.markRetry(sql, d, now + retryDelay(d.tries + 1), error);
}

export {
  groupBuilt,
  groupGone,
  APPROVAL_JOB,
  awaitsApproval,
  changeOf,
  askedOn,
  DISPATCH_BATCH,
  DISPATCH_COST,
  DISPATCH_HORIZON_MS,
  MAX_TITLE,
  insertQueued,
  messageOf,
  retryDelay,
  dispatchFor,
  pullDispatchFor,
  recordDispatch as record,
  armDispatch as arm,
  sendDue,
};
