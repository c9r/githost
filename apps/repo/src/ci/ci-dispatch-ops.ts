// CI dispatch (design/repo.md, ci): an event that can start workflows becomes a pending dispatch, in
// the transaction that records the event, and `ci/dispatch` hands what's due to the engine's Runner,
// at most DISPATCH_BATCH a step. Each is admitted at the payer's Tenant first, so a payer over its CI
// minutes is refused before a runner starts. A dispatch no runner takes is tried again with backoff,
// and fails at DISPATCH_HORIZON_MS. The engine reads the workflow files at the commit: when none of
// them starts on the event, the dispatch ends with no runner started. Otherwise the runner decides
// which run, since it can tell more (changed paths, a file that's wrong).
import { JOB_ID } from "@githost/directory/read";
import { capPerms } from "@githost/lib/claims";
import * as Queue from "@githost/lib/queue";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import { isEnded } from "../refs/refs.ts";
import { readWorkflows } from "./ci-checkout.ts";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import type * as Decisions from "../decisions/decisions.ts";
import type * as Events from "../events/events.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Refs from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiConcurrencyOps from "./ci-concurrency-ops.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiPlaceholderSql from "./ci-placeholder-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";
import * as CiTriggers from "./ci-triggers.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";

/**
 * Dispatches sent per step: each is a Tenant admission, a read of its workflow files on its first
 * admitted try (a fork pull's borrows the head's packs first), a pull's GitHub body named (pullBodyOf),
 * and a Runner call, with one logins read for them all (DISPATCH_COST). Few enough that an alarm has room for a webhook's send beside
 * them; a full batch arms the next step at once.
 */
const DISPATCH_BATCH = 2;
/** The most subrequests a ci/dispatch step makes. */
const DISPATCH_COST = 1 + DISPATCH_BATCH * 5;
/** A dispatch no runner has taken for this long fails. */
const DISPATCH_HORIZON_MS = 6 * 3600_000;
/**
 * The most CI a repository has in flight, as main held it: runs not yet completed, and dispatches
 * sent that no run registered yet. Past it, pending dispatches wait, so a push of many branches
 * doesn't start a runner for each at once.
 */
const MAX_IN_FLIGHT = 20;
/** How recent a sent, unregistered dispatch must be to count as in flight (the runner registers its
 * runs as soon as it reads the workflows; one that never does stops holding room). */
const UNREGISTERED_MS = 10 * 60_000;
/** The one job of a run none of whose own could start, as the runner names it: not a job id. */
const WORKFLOW_JOB = "(workflow)";
/** The most of a reason an annotation carries. */
const MAX_REASON = 4096;
/** The most silent dispatches a step judges; a full batch arms the next step at once. */
const SWEEP_BATCH = 8;
/** What a lost dispatch, and each job its runner left unfinished, says happened. */
const LOST =
  "The runner stopped answering: nothing was heard from it for 15 minutes, so its unfinished work ended failed. Re-run it once a runner is up.";
const LOST_TITLE = "The runner stopped answering";
/** While the repository is at MAX_IN_FLIGHT, how long before the next step looks again. */
const IN_FLIGHT_WAIT_MS = 30_000;
const ZERO_OID = "0".repeat(40);
const OID = /^[0-9a-f]{40}$/;

/** The wait before try `tries` (1-based): 15 s, 30 s, 1 min, 2 min, 4 min, then every 5 min. */
function retryDelay(tries: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, tries - 1), 5 * 60_000);
}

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

/** How often a run's account is looked up again before it's taken to be gone. */
const NAME_TRIES = 3;

/** A title's most characters in a dispatch (the run's display title). */
const MAX_TITLE = 256;

/**
 * The `pull_request` dispatch a pull event asks for, from the pull as it stands (read in the event's
 * transaction), or undefined. A head in another repository (a fork's) is marked `fork`: its jobs get
 * no secrets and read-only tokens, and, when its author can't write here, each run it registers
 * waits for a writer's approval (registerRun's hold). Reading a fork's head from here borrows its packs
 * (ci-checkout.ts).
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

/** The stand-in job of a run waiting for approval: its one check, shown on the pull and the run. */
const APPROVAL_JOB = "(approval)";

/**
 * Whose approval dispatch `ref`'s registrations wait on: the pull's author, for a fork's pull
 * dispatch that isn't a re-run (a re-run or an approval is a writer's own act), else null. The
 * passes registerRun the answer; nothing is asked for any other dispatch.
 * Whose approval dispatch `d`'s runs wait on: the pull's author, as it opened it, for a fork's pull
 * dispatch that isn't a re-run (a re-run or an approval is a writer's own act), else null. Whether
 * they can write here is asked (writesHere); nothing is asked for any other dispatch.
 */
function forkAuthorOf(
  sql: Repo.Context["sql"],
  ref: Dispatch.Ref,
): Acts.Def | null {
  const d = CiDispatchSql.select(sql, ref);
  const pr = d?.body.pr;
  if (d === undefined || pr?.fork !== true || d.body.rerun !== undefined)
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
  if (body.pr?.fork === true)
    return "Pull request #" + String(body.pr.number) + " comes from a fork";
  if (run !== undefined && run.approved !== null)
    return "This run needed approval to start";
  if (own.paths.has(path)) return null;
  return own.outside
    ? "This proposal changes files whoever pushed it may not"
    : "Its workflow file isn't the default branch's, and whoever pushed the commit may not change workflows";
}

/**
 * Whether a run of `body` is the repository's own code, which may have its secrets and the token its
 * workflow asks for; `why` not, a sentence. A fork's never is. The one place this is asked, once for
 * each registration.
 *
 * `run`: the run it starts again, if any. One that needed approval stays as it was approved, without
 * secrets.
 */
function trustOf(
  body: Dispatch.Body,
  run: Pick<Ci.RunVal, "approved"> | undefined,
): { readonly ok: true } | { readonly ok: false; readonly why: string } {
  if (body.pr?.fork === true)
    return {
      ok: false,
      why:
        "Pull request #" +
        String(body.pr.number) +
        " comes from a fork, and its author can't write to this repository.",
    };
  if (run !== undefined && run.approved !== null)
    return { ok: false, why: "This run needed approval to start." };
  return { ok: true };
}

/** A registration's answer: `made` now or before, and whether its jobs may have secrets (trustOf). */
interface Registration {
  readonly made: boolean;
  readonly trusted: boolean;
  readonly registered: Dispatch.Registered;
}

/** A fork's job permissions: whatever the workflow asks, read at most (as GitHub's). */
function readOnly(
  perms: Dispatch.RegisterJob["perms"],
): Dispatch.RegisterJob["perms"] {
  if (perms === null) return null;
  return Object.fromEntries(
    Object.keys(perms).map((k) => [k, "read"]),
  ) as Dispatch.RegisterJob["perms"];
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
  // Saved work isn't a push to build: a stopped agent could change a workflow there, and the run
  // would hold the repository's secrets (rev-authority).
  if (isEnded(ref)) return undefined;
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
  repoId: number,
  event: Events.Def & { readonly seq: number },
  standing: Events.Standing,
  now: number,
): void {
  // What a job's own token does starts no run, as on GitHub: a workflow can't set itself off.
  if (event.actor === null || event.actor.accountId === JOB_ID) return;
  const body =
    dispatchFor(event) ?? pullDispatchFor(context.sql, repoId, event);
  if (body === undefined) return;
  const made = CiDispatchSql.insert(
    context.sql,
    {
      dispatchId: crypto.randomUUID(),
      eventId: "e" + String(event.seq),
      body,
      actorId: event.actor.accountId,
      actorOwnerId: event.actor.ownerId,
      standing: body.pr?.fork === true ? "stranger" : standing,
    },
    now,
    now,
  );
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
        standing: "writer",
      },
      now,
      now,
    );
  armDispatch(sql, now);
}

/** Why a dispatch ended without a runner: nothing in it runs. */
const NOTHING_STARTS = "None of the commit's workflows start on this event";

/** Why a group's CI ended early. */
const GROUP_GONE =
  "its merge queue group is gone: rebuilt, removed from the queue, or landed";

/**
 * The group at `ref` is gone (rebuilt, removed or landed), in the transaction that drops its ref:
 * what it started ends cancelled. A dispatch with nothing registered ends here; a registered run is
 * asked to cancel, which its runner hears at its next report. SQL only, over the group's dispatches.
 */
function groupGone(sql: Repo.Context["sql"], ref: string, now: number): void {
  for (const d of CiDispatchSql.selectGroup(sql, ref)) {
    const ended = CiPlaceholderSql.takeAll(sql, d);
    for (const runId of ended) CiPlaceholderSql.cancelRun(sql, runId, now);
    WatchesOnceArm.dispatchMoved(sql, d.body, ended);
    if (CiDispatchSql.cancelUnstarted(sql, d, GROUP_GONE)) continue;
    for (const runId of CiDispatchSql.selectOpenRuns(sql, d))
      CiRunsSql.requestCancel(sql, runId, now);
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
 * One ci/dispatch step: send what's due, at most DISPATCH_BATCH, and arm the next. Subrequests: one
 * directory read for the logins, then per dispatch the Tenant's admission, on its first admitted
 * try one engine read of its workflow files (its placeholders), and the Runner's call.
 */
/**
 * A pull dispatch's `github.event`: GitHub's `pull_request` body for the event that made it, as its
 * webhook has it (`merged`, `label`, `labels`, `draft` and the rest), shaped when it's sent. Sent as
 * `pullPayload`, which a runner that predates it ignores, making its short body and judging the
 * workflows' `types` against `pr.action` as before; never as `payload`, which it would take as judged. Undefined for any other dispatch, a
 * re-run, or an event no longer kept: the runner then makes the short body it always has. 1
 * subrequest, the names.
 */
async function pullBodyOf(
  context: Repo.Context,
  d: Dispatch.Val,
): Promise<Record<string, unknown> | undefined> {
  const action = d.body.pr?.action;
  if (
    d.body.event !== "pull_request" ||
    action === undefined ||
    d.body.rerun !== undefined ||
    d.body.payload !== undefined ||
    d.eventId === null ||
    !d.eventId.startsWith("e")
  )
    return undefined;
  const access = { context, claims: undefined, iss: undefined };
  const ev = WebhooksOps.eventAt(access, Number(d.eventId.slice(1)));
  if (ev === null) return undefined;
  return eventBody(access, ev, WebhooksOps.eventFacts(ev), {
    event: "pull_request",
    action,
  });
}

async function sendDue(context: Repo.Context, now: number): Promise<void> {
  const { sql, ports } = context;
  // Only the message the mark names goes on. Arming replaces the one waiting, but not one that threw
  // and is held: that one ends here if a sooner step has run since.
  const armed = CiDispatchSql.selectArmed(sql);
  if (armed !== null && armed > now) return;
  const swept = sweep(context, now);
  const { due, room } = context.storage.transactionSync(() => {
    CiDispatchSql.disarm(sql);
    const room =
      MAX_IN_FLIGHT -
      CiDispatchSql.countInFlight(sql, now - UNREGISTERED_MS, MAX_IN_FLIGHT);
    return {
      due:
        room > 0
          ? CiDispatchSql.selectDue(sql, now, Math.min(DISPATCH_BATCH, room))
          : [],
      room,
    };
  });
  const live: Dispatch.Val[] = [];
  for (const d of due) {
    if (d.createdAt <= now - DISPATCH_HORIZON_MS) {
      const why =
        "No runner took this run in 6 hours" +
        (d.error !== null ? " (last: " + d.error + ")" : "");
      CiDispatchSql.markEnded(sql, d, "failed", why);
      endPlaceholders(context, d, { title: "No runner took it", why }, now);
    } else if (d.actorId === null)
      CiDispatchSql.markEnded(sql, d, "failed", "No one to run it as");
    else live.push(d);
  }
  if (live.length > 0) {
    const repo = context.entity;
    const ids = new Set([repo.ownerId]);
    for (const d of live) if (d.actorId !== null) ids.add(d.actorId);
    let logins: ReadonlyMap<number, string>;
    try {
      logins = await ports.directory.logins([...ids]);
    } catch (error) {
      logins = new Map();
      for (const d of live) retry(sql, d, now, "logins: " + messageOf(error));
      live.length = 0;
    }
    const owner = logins.get(repo.ownerId);
    for (const d of live) {
      const actor = d.actorId === null ? undefined : logins.get(d.actorId);
      // The directory answered and doesn't know them: a moment's lag, or an account that's gone.
      if (owner !== undefined && actor === undefined && d.tries >= NAME_TRIES) {
        const why = "The account it would run as doesn't exist";
        CiDispatchSql.markEnded(sql, d, "failed", why);
        endPlaceholders(context, d, { title: "Not started", why }, now);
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
        const admitted = await ports.tenant.admitCi(repo.tenantId, {
          repoId: repo.repoId,
        });
        if (!admitted.ok) {
          // Never silent: each run it would have started shows, failed, saying why. Their workflows
          // are read as for a dispatch that's sent, and again on the next try when they can't be.
          if (!CiPlaceholderSql.isPlaced(sql, d))
            await placehold(context, d, now);
          if (!CiPlaceholderSql.isPlaced(sql, d)) {
            retry(sql, d, now, "the commit's workflows couldn't be read");
            continue;
          }
          const why = overLimitWords(admitted);
          CiDispatchSql.markEnded(sql, d, "refused", why);
          endPlaceholders(
            context,
            d,
            { title: "Not started: CI minutes used up", why },
            now,
          );
          continue;
        }
      } catch (error) {
        retry(sql, d, now, "admission: " + messageOf(error));
        continue;
      }
      // Its runs show as queued from now, whether or not a runner takes it yet. When none of its
      // workflows start, it ends here, and no runner is started to find that out.
      if (
        !CiPlaceholderSql.isPlaced(sql, d) &&
        (await placehold(context, d, now)) === "nothing"
      ) {
        CiDispatchSql.markEnded(sql, d, "cancelled", NOTHING_STARTS);
        continue;
      }
      // Cancelled while its workflows were read (a merge group that went): no runner starts.
      if (CiDispatchSql.select(sql, d)?.state !== "pending") continue;
      // Handed over before the call: the runner reads the dispatch (its workflows, its commit) as
      // soon as it has answered, before its answer is back here. Not taken, it's pending again.
      let payload: Record<string, unknown> | undefined;
      try {
        payload = await pullBodyOf(context, d);
      } catch (error) {
        retry(sql, d, now, "the pull's event body: " + messageOf(error));
        continue;
      }
      CiDispatchSql.markSent(sql, d, Date.now());
      let sent: Dispatch.Sent;
      try {
        sent = await ports.runner.dispatch(
          {
            dispatchId: d.dispatchId,
            repo: owner + "/" + repo.name,
            actor,
            ...d.body,
            ...(payload === undefined ? {} : { pullPayload: payload }),
            // The variables as they stand when it's sent, as GitHub's `vars` (never stored with it).
            vars: CiSecretsOps.varsOf(context),
          },
          repo.repoId,
        );
      } catch (error) {
        sent = { kind: "retry", error: "runner: " + messageOf(error) };
      }
      // A runner that registered runs while its answer was on the way took it, whatever it said.
      if (sent.kind === "taken" || !CiDispatchSql.unsend(sql, d)) continue;
      if (sent.kind === "refused") {
        const why =
          "The runner refused this " +
          d.body.event +
          " run, so it will not start: " +
          sent.error +
          ". Nothing retries it; re-run it once the runner is fixed.";
        CiDispatchSql.markEnded(sql, d, "refused", why);
        endPlaceholders(
          context,
          d,
          { title: "The runner refused it", why },
          now,
        );
      } else retry(sql, d, now, sent.error);
    }
  }
  context.storage.transactionSync(() => {
    // One refused, failed, or found to start nothing records no event: its watchers look again.
    for (const d of due) WatchesOnceArm.dispatchMoved(sql, d.body);
    const at: number[] = [];
    const next = CiDispatchSql.selectNextDue(sql);
    // At the cap (this step took the last room), look again in a while rather than at once.
    if (next !== null)
      at.push(
        Math.max(next, room > due.length ? now : now + IN_FLIGHT_WAIT_MS),
      );
    // And when the longest silent runner will have been silent too long (at once past a full batch).
    const seen = CiDispatchSql.selectFirstSeen(sql);
    if (seen !== null)
      at.push(
        swept ? now : Math.max(now, seen + CiDispatchSql.DISPATCH_GRACE_MS),
      );
    // Once, for the sooner: armed for the later first, both would be queued.
    if (at.length > 0) armDispatch(sql, Math.min(...at));
  });
}

/**
 * The sent dispatches whose runner has said nothing for DISPATCH_GRACE_MS (ci/0019), a batch a step,
 * in one transaction. A running job reports every 30 s and a waiting one asks as often, so silence
 * that long is a runner that died: what its dispatch left unfinished ends failed (its queued runs,
 * its runs' unfinished jobs, each saying why) and the dispatch is failed, rather than leaving runs
 * queued for good; its claims end as any finished dispatch's, DISPATCH_GRACE_MS on. One whose work
 * all finished is simply no longer watched. SQL only. Whether it judged a full batch.
 */
function sweep(context: Repo.Context, now: number): boolean {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const silent = CiDispatchSql.selectSilent(
      sql,
      now - CiDispatchSql.DISPATCH_GRACE_MS,
      SWEEP_BATCH,
    );
    for (const d of silent) {
      if (failOpen(context, d, { title: LOST_TITLE, why: LOST }, now) > 0)
        CiDispatchSql.markLost(sql, d, LOST);
      CiDispatchSql.unwatch(sql, d);
      const body = CiDispatchSql.select(sql, d)?.body;
      if (body !== undefined) WatchesOnceArm.dispatchMoved(sql, body);
    }
    return silent.length === SWEEP_BATCH;
  });
}

/** Why a run's jobs end failed without a runner's report: what its page shows. */
interface Failure {
  readonly title: string;
  readonly why: string;
}

/** Everything the dispatch left unfinished ends failed: its placeholders, its open runs. How many. */
function failOpen(
  context: Repo.Context,
  d: Dispatch.Ref,
  failure: Failure,
  now: number,
): number {
  const runs = [
    ...CiPlaceholderSql.takeAll(context.sql, d),
    ...CiDispatchSql.selectOpenRuns(context.sql, d),
  ];
  for (const runId of runs) failRun(context, runId, failure, now);
  return runs.length;
}

/**
 * Run `runId` ends failed, saying why: each of its attempt's unfinished jobs, with `failure` as its
 * annotation. A run with no jobs yet (a placeholder) gets one, so there is somewhere to say it.
 */
function failRun(
  context: Repo.Context,
  runId: number,
  failure: Failure,
  now: number,
): void {
  const { sql } = context;
  const repoId = context.entity.repoId;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const run = CiRunsSql.selectRun(sql, repoId, runId);
  if (run === undefined || run.status === "completed") return;
  const jobs = CiRunsSql.selectJobs(
    sql,
    repoId,
    runId,
    run.attempt,
    0,
    MAX_JOBS,
  );
  // No jobs: nothing registered it, so nothing has said it was asked for either.
  if (jobs.length === 0) {
    const job = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid: run.headOid,
        headBranch: run.headBranch,
        name: failure.title,
        creator: run.actor,
        status: "queued",
        conclusion: null,
        detailsUrl: null,
        externalId: null,
        startedAt: null,
        completedAt: null,
        output: null,
        job: {
          runId,
          suiteId: run.suiteId,
          attempt: run.attempt,
          key: WORKFLOW_JOB,
          needs: [],
          perms: null,
        },
      },
      now,
    );
    CiJobsOps.recordRequested(context, run, now);
    CiJobsOps.recordQueued(context, run, job, now);
    jobs.push(job);
  }
  for (const job of jobs) {
    if (job.status === "completed") continue;
    CiJobsOps.writeJob(
      access,
      job,
      CiRunsSql.selectRun(sql, repoId, runId) ?? run,
      {
        status: "completed",
        conclusion: "failure",
        completedAt: now,
        annotations: [
          {
            path: ".github",
            startLine: 1,
            endLine: 1,
            level: "failure",
            title: failure.title,
            message: failure.why.slice(0, MAX_REASON),
          },
        ],
      },
      now,
    );
  }
}

/** The event a dispatch's workflows are judged against, as the runner judges them. */
function triggerEventOf(body: Dispatch.Body): CiTriggers.TriggerEvent {
  if (body.event === "pull_request" || body.event === "pull_request_target")
    return {
      name: body.event,
      ref: body.pr?.baseRef ?? "",
      action: body.pr?.action,
    };
  if (body.event === "merge_group")
    return { name: body.event, ref: body.mergeGroup?.baseRef ?? "" };
  return { name: body.event, ref: body.ref };
}

/**
 * A dispatch's placeholders (ci/0018-placeholders): a queued run for each workflow it will start,
 * as GitHub's runs are queued the moment a push lands, and none for a disabled one. A
 * workflow_dispatch names its one workflow, and an event judged here its several; a re-run has its
 * run already; any other event reads the commit's workflow files (one engine call, after a fork
 * head's loan) and keeps those whose `on:` it passes (CiTriggers). A push to the default branch also lists
 * its other workflows, as GitHub does, so one that only runs by hand can be found before it has.
 * Made once: when the engine can't read them, the next try reads again.
 *
 * "nothing" when the files were all read and none of them starts: the dispatch needs no runner.
 * "runner" otherwise, files that couldn't be read or judged included, since the runner says why.
 */
async function placehold(
  context: Repo.Context,
  d: Dispatch.Val,
  now: number,
): Promise<"runner" | "nothing"> {
  const { sql } = context;
  let nothing = false;
  let found: { readonly path: string; readonly name: string | null }[];
  let listed: typeof found = [];
  if (d.body.rerun !== undefined) found = [];
  else if (
    d.body.event === "workflow_dispatch" ||
    d.body.workflows !== undefined
  ) {
    const off = CiRunsSql.disabledPaths(sql);
    const asked =
      d.body.workflows ??
      (d.body.workflow === undefined ? [] : [d.body.workflow]);
    found = asked
      .filter((path) => !off.has(path))
      .map((path) => ({ path, name: CiPlaceholderSql.knownName(sql, path) }));
    // Turned off since it was asked for.
    nothing = asked.length > 0 && found.length === 0;
  } else {
    let files: Dispatch.Workflows;
    try {
      const answer = await readWorkflows<Dispatch.Workflows>(context, d.body);
      if (!answer.ok) return "runner";
      files = answer.value;
    } catch {
      return "runner";
    }
    // Past the engine's caps the runner starts none, and says so: nothing to hold a place for.
    const e = triggerEventOf(d.body);
    const all = files.truncated
      ? []
      : files.files.map((f) => ({
          path: f.path,
          ...CiTriggers.triggerOf(f.content, e),
        }));
    const off = CiRunsSql.disabledPaths(sql);
    found = all.filter((f) => f.starts && !off.has(f.path));
    if (
      d.body.event === "push" &&
      d.body.ref === "refs/heads/" + context.entity.defaultBranch
    )
      listed = all.filter((f) => !f.starts);
    nothing = !files.truncated && found.length === 0;
  }
  context.storage.transactionSync(() => {
    const now2 = Math.max(now, Date.now());
    for (const f of listed)
      CiRunsSql.registerWorkflow(
        sql,
        context.entity.repoId,
        { path: f.path, name: f.name ?? f.path },
        now2,
      );
    if (d.actorId !== null && CiDispatchSql.select(sql, d)?.state === "pending")
      for (const f of found) {
        const run = insertQueued(context, d, f, now2);
        if (run === undefined) continue;
        CiPlaceholderSql.insert(sql, d, f.path, run.runId);
      }
    CiPlaceholderSql.markPlaced(sql, d);
  });
  return nothing ? "nothing" : "runner";
}

/** A queued run, no jobs yet, of the dispatch's workflow: undefined for one made for no one. */
function insertQueued(
  context: Repo.Context,
  d: Pick<
    Dispatch.Def,
  >,
  workflow: { readonly path: string; readonly name: string | null },
  now: number,
): Ci.RunVal | undefined {
  const { sql } = context;
  const repoId = context.entity.repoId;
  if (d.actorId === null) return undefined;
  const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
  const { workflowId } = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    { path: workflow.path, name: workflow.name ?? workflow.path },
    now,
  );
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
      standing: d.standing,
    },
    now,
  );
}

/** A dispatch that ended before a runner took it: its placeholders end failed, saying why. */
function endPlaceholders(
  context: Repo.Context,
  d: Dispatch.Ref,
  failure: Failure,
  now: number,
): void {
  context.storage.transactionSync(() => {
    for (const runId of CiPlaceholderSql.takeAll(context.sql, d))
      failRun(context, runId, failure, now);
  });
}

/**
 * POST /ci/dispatches/:id/failed: the runner can't go on, and nothing else would say so. With a
 * workflow, that one's run ends failed with the reason: its placeholder, the run it registered, or
 * one made here. Without, the whole dispatch: everything it left unfinished, and the dispatch
 * itself. A re-run's has its run already, at the attempt before, so it's the dispatch that fails
 * (the run says its re-run did). How many runs it ended.
 */
function fail(
  context: Repo.Context,
  ref: Dispatch.Ref,
  report: FailedReport,
  now: number,
): { readonly failed: number } {
  const { sql } = context;
  const failure: Failure = { title: "Not started", why: report.reason };
  return context.storage.transactionSync(() => {
    const d = CiDispatchSql.select(sql, ref);
    if (d === undefined || d.state !== "sent") return { failed: 0 };
    if (report.workflow === undefined || d.body.rerun !== undefined) {
      const failed = failOpen(context, ref, failure, now);
      CiDispatchSql.markLost(sql, ref, report.reason);
      CiDispatchSql.unwatch(sql, ref);
      WatchesOnceArm.dispatchMoved(sql, d.body);
      return { failed };
    }
    const path = report.workflow;
    const known = CiDispatchSql.selectRegistration(sql, ref, path);
    if (known !== undefined) {
      const open = CiDispatchSql.selectOpenRuns(sql, ref).includes(known);
      if (open) failRun(context, known, failure, now);
      return { failed: open ? 1 : 0 };
    }
    // Refused because its merge group went (registerRun): cancelled already, not a failure.
    if (groupIsGone(sql, d)) return { failed: 0 };
    const name = CiPlaceholderSql.knownName(sql, path);
    const runId =
      CiPlaceholderSql.take(sql, ref, path) ??
      insertQueued(context, d, { path, name }, now)?.runId;
    if (runId === undefined) return { failed: 0 };
    CiDispatchSql.insertRegistration(sql, ref, path, runId, 1, now);
    failRun(context, runId, failure, now);
    return { failed: 1 };
  });
}

interface FailedReport {
  readonly workflow?: string | undefined;
  readonly reason: string;
}

/** POST /ci/dispatches/:id/failed's body: `{workflow?, reason}`. */
function parseFailed(body: unknown): FailedReport {
  if (!isRecord(body)) return contract("Body must be an object");
  const { workflow, reason } = body;
  if (typeof reason !== "string" || reason === "")
    return contract("reason must say why");
  if (workflow === undefined) return { reason };
  // The path may be what was refused, so any file's is taken, cut to what a path may be.
  if (typeof workflow !== "string" || workflow === "")
    return contract("workflow must be a workflow's path");
  return { workflow: workflow.slice(0, MAX_PATH), reason };
}

/**
 * POST /ci/dispatches/:id/settled: the runner read the dispatch's workflows and starts `keep` (each
 * registers, or has); the placeholders of the rest go, as runs GitHub would never have shown.
 */
function settle(
  context: Repo.Context,
  ref: Dispatch.Ref,
  keep: readonly string[],
): { readonly dropped: number } {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const gone = CiPlaceholderSql.takeOthers(sql, ref, keep);
    for (const runId of gone) CiPlaceholderSql.dropRun(sql, runId);
    const body = CiDispatchSql.select(sql, ref)?.body;
    if (body !== undefined) WatchesOnceArm.dispatchMoved(sql, body, gone);
    return { dropped: gone.length };
  });
}

/** POST /ci/dispatches/:id/settled's body: `{workflows: [path…]}`, the workflows the runner starts. */
function parseSettled(body: unknown): readonly string[] {
  const v: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "workflows")
      : undefined;
  if (
    !Array.isArray(v) ||
    v.length > 1000 ||
    !v.every((p) => typeof p === "string" && p.length <= MAX_PATH)
  )
    return contract("workflows must be a list of workflow paths");
  return v as string[];
}

/** Whether the dispatch may run a workflow file: not disabled, and among those judged here, if it was. */
function runs(
  sql: Repo.Context["sql"],
  body: Dispatch.Body,
): (file: { readonly path: string }) => boolean {
  if (body.rerun !== undefined) return () => true;
  const off = CiRunsSql.disabledPaths(sql);
  return ({ path }) =>
    !off.has(path) && (body.workflows?.includes(path) ?? true);
}

/**
 * GET /ci/dispatches/:id/workflows: a sent dispatch's workflow files at its own commit, one engine
 * read, and for a fork's pull the loan of the head's packs before it. 404 for a dispatch that isn't
 * sent (pending, ended or unknown): the runner only has one once it's sent. The engine's refusal of
 * the commit (404) is a 404; any other failure a 502. Without the
 * disabled workflows, and only those an event judged here starts; a re-run's was judged when asked.
 */
async function dispatchWorkflows(
  context: Repo.Context,
  ref: Dispatch.Ref,
): Promise<Dispatch.Workflows> {
  const d = CiDispatchSql.select(context.sql, ref);
  if (d === undefined || d.state !== "sent")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no dispatch " + ref.dispatchId + " in flight",
    });
  const answer = await readWorkflows<Dispatch.Workflows>(context, d.body);
  if (answer.ok)
    return {
      ...answer.value,
      files: answer.value.files.filter(runs(context.sql, d.body)),
    };
  throw new HttpError(
    answer.status === 404
      ? {
          status: 404,
          type: "not-found",
          message: "the dispatch's commit isn't stored",
        }
      : { status: 502, type: "engine", message: "engine: " + answer.message },
  );
}

/** A run's most jobs (GitHub's matrix limit, which the runner expands before it registers). */
const MAX_JOBS = 256;
/** A workflow file's path's and a name's most characters. */
const MAX_PATH = 255;
const MAX_NAME = 255;
/**
 * A job's key is its run's own name for it: its id in the file, a matrix job's id with its values
 * ("build (linux, 1)"), or the runner's for a workflow that can't run ("(workflow)").
 */
const MAX_KEY = 1024;
/** A workflow file, or the directory when its files together are past the engine's caps. */
const WORKFLOW_PATH = /^\.github\/workflows(\/[^/]+\.ya?ml)?$/;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** Text only people read (a title, a name): cut to MAX_NAME, never a reason to refuse a run. */
const clip = (text: string): string => text.slice(0, MAX_NAME);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** POST /ci/dispatches/:id/runs's body, checked whole: a body this deploy can't read is a 400. */
function parseRegister(body: unknown): Dispatch.RegisterBody {
  if (!isRecord(body)) return contract("Body must be an object");
  const { workflowPath, workflowName, jobs, title } = body;
  const concurrency = CiConcurrencyOps.parseGroup(body.concurrency);
  if (
    typeof workflowPath !== "string" ||
    workflowPath.length > MAX_PATH ||
    !WORKFLOW_PATH.test(workflowPath)
  )
    contract("workflowPath must be .github/workflows/<file>.yml");
  if (typeof workflowName !== "string" || workflowName === "")
    contract("workflowName must be a name");
  if (title !== undefined && typeof title !== "string")
    contract("title must be a string");
  if (!Array.isArray(jobs) || jobs.length === 0 || jobs.length > MAX_JOBS)
    return contract("jobs must be a list of 1 to " + String(MAX_JOBS));
  const keys = new Set<string>();
  const parsed = jobs.map((j: unknown): Dispatch.RegisterJob => {
    if (!isRecord(j))
      return contract("each job is {key, name, needs?, permissions?}");
    const { key, name, needs, permissions } = j;
    if (
      typeof key !== "string" ||
      key === "" ||
      key.length > MAX_KEY ||
      key === APPROVAL_JOB ||
      keys.has(key)
    )
      contract(
        "each job needs its own key, 1 to " + String(MAX_KEY) + " characters",
      );
    if (typeof name !== "string" || name === "")
      contract("each job needs a name");
    const list = needs === undefined ? [] : needs;
    if (!Array.isArray(list) || !list.every((n) => typeof n === "string"))
      contract("a job's needs are its jobs' keys");
    if (
      permissions !== undefined &&
      permissions !== null &&
      !isRecord(permissions)
    )
      contract("a job's permissions are {scope: read | write}");
    keys.add(key as string);
    return {
      key: key as string,
      name: clip(name as string),
      needs: list as string[],
      perms:
        permissions === undefined || permissions === null
          ? null
          : capPerms(permissions),
    };
  });
  for (const j of parsed)
    for (const n of j.needs)
      if (!keys.has(n) || n === j.key)
        contract(
          "job " +
            j.key +
            " needs " +
            n +
            ", which isn't another job of this run",
        );
  return {
    workflowPath: workflowPath as string,
    workflowName: clip(workflowName as string),
    jobs: parsed,
    ...(title === undefined ? {} : { title: clip(title as string) }),
    ...(concurrency === undefined ? {} : { concurrency }),
  };
}

/** The branch a dispatch's run is on: a push's branch, a pull's head branch, else none (a tag). */
function headBranchOf(body: Dispatch.Body): string | null {
  if (body.pr !== undefined) return body.pr.headRef;
  return body.ref.startsWith("refs/heads/")
    ? body.ref.slice("refs/heads/".length)
    : null;
}

/**
 * POST /ci/dispatches/:id/runs: the run the runner made of one of a sent dispatch's workflows, with
 * its jobs queued, in one transaction and no subrequest. Registering the same workflow of the same
 * dispatch again answers the run made the first time (`made` false), so a runner's retry makes
 * nothing more. 404 for a dispatch that isn't sent.
 */
function registerRun(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  reg: Dispatch.RegisterBody,
  own: Own,
  forkWaits: boolean,
  now: number,
): Registration {
  return access.context.storage.transactionSync(() => {
    const r = registerInTransaction(access, ref, reg, forkWaits, now);
    const g = reg.concurrency;
    if (g === undefined || r.registered.cancelled === true) return r;
    const concurrency = r.made
      ? CiConcurrencyOps.acquireForRun(access, r.registered.runId, g, now)
      : CiConcurrencyOps.registeredAgain(access, r.registered.runId, now);
    return { ...r, registered: { ...r.registered, concurrency } };
  });
}

/** registerRun's writes, in its transaction (its group taken after, in the same one). */
function registerInTransaction(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  reg: Dispatch.RegisterBody,
  forkWaits: boolean,
  now: number,
): Registration {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const d = CiDispatchSql.select(sql, ref);
  if (d === undefined || d.state !== "sent" || d.actorId === null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no dispatch " + ref.dispatchId + " in flight",
    });
  // Another of its workflows registered before the group went, so the dispatch is still sent.
  if (groupIsGone(sql, d))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "dispatch " + ref.dispatchId + ": " + GROUP_GONE,
    });
  const known = CiDispatchSql.selectRegistration(sql, ref, reg.workflowPath);
  if (known !== undefined) {
    const run = CiRunsSql.selectRun(sql, repoId, known);
    if (run === undefined) throw new Error("registration without its run");
    const jobs = CiRunsSql.selectJobs(
      sql,
      repoId,
      known,
      run.attempt,
      0,
      MAX_JOBS,
    );
    const held = awaitsApproval(run, jobs);
    return {
      made: false,
      trusted: trustOf(d.body, run).ok,
      registered: {
        runId: known,
        runNumber: run.runNumber,
        attempt: run.attempt,
        jobs: held
          ? []
          : jobs.map((j) => ({ key: j.key ?? "", jobId: j.checkId })),
        ...(held ? { cancelled: true } : {}),
      },
    };
  }
  const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
  if (d.body.rerun !== undefined)
    return registerRerun(
      context,
      ref,
      d.body,
      d.body.rerun,
      reg,
      actor,
      now,
    );
  const headBranch = headBranchOf(d.body);
  const workflow = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    { path: reg.workflowPath, name: reg.workflowName },
    now,
  );
  // Its placeholder, when it has one (queued since the dispatch was admitted), becomes the run.
  const placeheld = CiPlaceholderSql.take(sql, ref, reg.workflowPath);
  if (placeheld !== undefined && reg.title !== undefined)
    CiPlaceholderSql.titleIfNone(sql, placeheld, reg.title);
  const adopted =
    placeheld === undefined
      ? undefined
      : CiRunsSql.selectRun(sql, repoId, placeheld);
  const run =
    adopted ??
    CiRunsSql.insertRun(
      sql,
      repoId,
      {
        workflowId: workflow.workflowId,
        title: d.body.pr?.title ?? d.body.headTitle ?? reg.title ?? null,
        event: d.body.event,
        headOid: d.body.sha,
        headBranch,
        actor,
        triggeringActor: actor,
        status: "queued",
        pulls: d.body.pr === undefined ? [] : [d.body.pr.number],
        standing: d.standing,
      },
      now,
    );
  const trust = trustOf(d.body, undefined);
  // A fork's waits unless its author writes here.
  if (!trust.ok && forkWaits)
    return holdRun(access, ref, reg.workflowPath, run, d.body, trust.why, now);
  CiJobsOps.recordRequested(context, run, now);
  const jobs = reg.jobs.map((j) => {
    const job = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid: d.body.sha,
        headBranch,
        name: j.name,
        creator: actor,
        status: "queued",
        conclusion: null,
        detailsUrl: null,
        externalId: null,
        startedAt: null,
        completedAt: null,
        output: null,
        job: {
          runId: run.runId,
          suiteId: run.suiteId,
          attempt: 1,
          key: j.key,
          needs: j.needs,
          perms: trust.ok ? j.perms : readOnly(j.perms),
        },
      },
      now,
    );
    CiJobsOps.recordQueued(context, run, job, now);
    return { key: j.key, jobId: job.checkId };
  });
  CiDispatchSql.insertRegistration(
    sql,
    ref,
    reg.workflowPath,
    run.runId,
    1,
    now,
  );
  return {
    made: true,
    trusted: trust.ok,
    registered: {
      runId: run.runId,
      runNumber: run.runNumber,
      attempt: 1,
      jobs,
    },
  };
}

/**
 * A re-run's registration, in registerRun's transaction: run `rerun.runId` starts its next attempt,
 * by the re-runner, with the jobs the runner planned. The jobs it runs are the asked ones and every
 * job that needs one (all of them when none were named), as the runner selects them; the rest carry
 * their last attempt's result over, since the runner doesn't run or report them.
 */
function registerRerun(
  context: Repo.Context,
  ref: Dispatch.Ref,
  body: Dispatch.Body,
  rerun: Dispatch.Rerun,
  reg: Dispatch.RegisterBody,
  actor: Repo.Actor,
  now: number,
): Registration {
  const { sql } = context;
  const repoId = context.entity.repoId;
  const run = CiRunsSql.selectRun(sql, repoId, rerun.runId);
  if (run === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no run " + String(rerun.runId) + " to re-run",
    });
  const selected = new Set(rerun.jobs ?? reg.jobs.map((j) => j.key));
  // The workflow can't run this time: its one job is that failure, whichever jobs were asked for.
  selected.add(WORKFLOW_JOB);
  for (let grew = true; grew;) {
    grew = false;
    for (const j of reg.jobs)
      if (!selected.has(j.key) && j.needs.some((n) => selected.has(n))) {
        selected.add(j.key);
        grew = true;
      }
  }
  const before = new Map(
    CiRunsSql.selectJobs(sql, repoId, run.runId, run.attempt, 0, MAX_JOBS).map(
      (j) => [j.key ?? "", j],
    ),
  );
  const attempt = run.attempt + 1;
  const trusted = trustOf(body, run).ok;
  const next: Ci.RunVal = {
    ...run,
    attempt,
    triggeringActor: actor,
    status: "queued",
    conclusion: null,
  };
  CiJobsOps.recordRequested(context, next, now);
  const jobs = reg.jobs.map((j) => {
    const last = selected.has(j.key) ? undefined : before.get(j.key);
    const job = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid: run.headOid,
        headBranch: run.headBranch,
        name: j.name,
        creator: actor,
        status: selected.has(j.key) ? "queued" : "completed",
        // A job the runner treats as done without its last result (new since) counts as it does.
        conclusion: selected.has(j.key)
          ? null
          : (last?.conclusion ?? "success"),
        detailsUrl: null,
        externalId: null,
        startedAt: last?.startedAt ?? null,
        completedAt: selected.has(j.key) ? null : (last?.completedAt ?? now),
        output: null,
        job: {
          runId: run.runId,
          suiteId: run.suiteId,
          attempt,
          key: j.key,
          needs: j.needs,
          perms: trusted ? j.perms : readOnly(j.perms),
        },
      },
      now,
    );
    if (selected.has(j.key)) CiJobsOps.recordQueued(context, next, job, now);
    return { key: j.key, jobId: job.checkId };
  });
  CiDispatchSql.insertRegistration(
    sql,
    ref,
    reg.workflowPath,
    run.runId,
    attempt,
    now,
  );
  return {
    made: true,
    trusted,
    registered: {
      runId: run.runId,
      runNumber: run.runNumber,
      attempt,
      jobs,
    },
  };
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
 * run; the run reads completed and action_required; the owner is asked (a run_approval decision);
 * and the runner hears `cancelled`, so it starts nothing. Approving it (CiControlOps.approve) makes
 * its next attempt, through a re-run dispatch.
 */
function holdRun(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  workflowPath: string,
  run: Ci.RunVal,
  body: Dispatch.Body,
  now: number,
): Registration {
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
  CiDispatchSql.insertRegistration(sql, ref, workflowPath, run.runId, 1, now);
  CiJobsOps.recordRequested(
    context,
    { ...run, status: "completed", conclusion: "action_required" },
    now,
  );
  DecisionsOps.askRunApproval(
    access,
    { id: run.runId, title: run.title ?? workflowPath },
    changeOf(sql, body, run),
    context.entity.ownerId,
    now,
  );
  return {
    made: true,
    trusted: false,
    registered: {
      runId: run.runId,
      runNumber: run.runNumber,
      attempt: 1,
      jobs: [],
      cancelled: true,
    },
  };
}

/**
 * What an approval of a held run is about: the ref, who asks for it, and whose change it is, who
 * can't approve it. A pull's is its author's; a push's, whoever pushed the commit. A run started by
 * hand, by a schedule or by an issue's event has no author: starting it doesn't make the commit
 * theirs, and a repository's only writer could otherwise never approve a run they started.
 */
function changeOf(
  sql: Repo.Context["sql"],
  { pr }: Dispatch.Body,
  run: Pick<Ci.RunVal, "actor" | "runId">,
): Decisions.RunChange {
  const issue =
    pr === undefined ? undefined : IssuesSql.selectRow(sql, pr.number);
  const author =
    issue === undefined
      ? run.actor
      : { accountId: issue.authorId, ownerId: issue.authorOwnerId };
  return {
    ref: body.ref,
    askedBy: run.actor,
  };
}

function retry(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
  now: number,
  error: string,
): void {
  CiDispatchSql.markRetry(sql, d, now + retryDelay(d.tries + 1), error);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export {
  groupBuilt,
  groupGone,
  APPROVAL_JOB,
  awaitsApproval,
  forkAuthorOf,
  changeOf,
  DISPATCH_BATCH,
  DISPATCH_COST,
  DISPATCH_HORIZON_MS,
  MAX_IN_FLIGHT,
  retryDelay,
  MAX_TITLE,
  insertQueued,
  failRun,
  messageOf,
  dispatchFor,
  pullDispatchFor,
  recordDispatch as record,
  armDispatch as arm,
  sendDue,
  dispatchWorkflows as workflows,
  parseRegister,
  fail,
  parseFailed,
  WORKFLOW_JOB,
  parseSettled,
  registerRun,
  settle,
  MAX_JOBS,
};
