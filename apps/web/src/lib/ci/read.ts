// The Actions pages' reads on repo's CI client (plat-actors' ci-runs), as the pages render them:
// repo's runs and jobs carry people as account ids, so a page names everyone it shows in one
// directory batch, then maps repo's values onto the GitHub-shaped CiRun and CiJob it already
// draws. What repo doesn't answer yet is a gap (lib/gaps.ts), rendered absent.
//
// Bounds, in subrequests: runsPage 3 (the workflows, a page of runs, the people they name), 4 with
// an actor (its login looked up first);
// runPage 4 (the run, a page of its jobs, its artifacts, the people); jobPage 3 (the job, its run,
// the people); jobSummary 1 to 4 (a job's step summary, then its Markdown rendered, at most 3);
// commitChecks 3 to 5 (a page of check runs and the combined status, then the people; +1 the slice
// Load more opened, +1 the roll-up past one page); commitMarks 1 (a page of commits' states);
// commitAnnotations 1 (a commit's annotations, its newest check run per name);
// checkPage 1 to 7 (the check run; then its first page of annotations, its people and its
// summary and text rendered, at most 3, together; a job's stops at the check);
// jobLogRange 1 and jobLiveLog 1; jobLogTick 2 (the job, its live log's page).
// Each carries the viewer's seal (lib/repo/collab.ts onRepo).

import { accountByLogin, agentsByLogins } from "@githost/directory/read";
import type * as Ci from "@githost/repo/ci";
import { HttpError } from "@githost/lib/http-error";
import { dispatchInputsOf, type DispatchInput } from "@githost/repo/ci-inputs";
import * as CiClient from "@githost/repo/ci-client";
import { rerunClosed } from "@githost/repo/ci-rerun";
import { downloadJobSummary } from "@githost/repo/ci-service-client";
import type {
  CheckAnnotation,
  CheckRun,
  CiJob,
  CiRun,
  CiUser,
  CiWorkflow,
  CommitCheckState,
  CommitStatus,
} from "../api";
import { ApiError } from "../api-error";
import type { CiConclusion } from "../ci";
import { checkPath, jobPath, settledSteps } from "../format";
import { type LogProgress, logProgress } from "../joblog";
import { exactly, type Tally } from "../paging";
import { namedOf } from "../reviews/read";
import { bodyOf } from "../code/shape";
import { bodies, onRepo, people, type People } from "../repo/collab";
import type { Services } from "../services/request";

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null =>
  ms === null ? null : iso(ms);

/** repo's conclusion as the pages draw it: they know no startup_failure, a failure to them. */
function conclusionOf(c: Ci.Conclusion | null): CiConclusion {
  return c === "startup_failure" ? "failure" : c;
}

/** Someone as a run names them: their login, and an agent's owner beside it (lib/collab.ts shownOwner). */
function userOf(who: People, id: number): CiUser {
  const n = namedOf(who(id));
  if (n.kind !== "agent") return { login: n.name, type: "User" };
  return n.forWhom === undefined
    ? { login: n.name, type: "Bot" }
    : {
        login: n.name,
        type: "Bot",
        agent_owner: { login: n.forWhom, type: null },
      };
}

/** A workflow as the Actions nav lists it. */
export function workflowOf(w: Ci.WorkflowVal): CiWorkflow {
  return {
    id: w.workflowId,
    name: w.name,
    path: w.path,
    can_start: w.canStart,
    unsupported_events: w.unsupportedEvents,
  };
}

/** Why nobody can re-run `r` now (the Repo would refuse it), in the page's words; null when it can be. */
function rerunClosedOf(r: Ci.RunVal): string | null {
  const closed = rerunClosed(r, Date.now());
  if (closed === null) return null;
  return closed.why === "workflow"
    ? "Its workflow is disabled: enable it to re-run this run."
    : "Runs can be re-run for 30 days, and this one is older.";
}

/** repo's run as the pages draw it. */
export function runOf(r: Ci.RunVal, who: People): CiRun {
  const approver =
    r.approved === null ? null : userOf(who, r.approved.by.accountId);
  return {
    id: r.runId,
    name: r.workflowName,
    display_title: r.title ?? r.workflowName,
    path: r.workflowPath,
    workflow_id: r.workflowId,
    run_number: r.runNumber,
    run_attempt: r.attempt,
    event: r.event,
    status: r.status,
    conclusion: conclusionOf(r.conclusion),
    head_branch: r.headBranch ?? "",
    head_sha: r.headOid,
    actor: userOf(who, r.actor.accountId),
    triggering_actor: userOf(who, r.triggeringActor.accountId),
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
    run_started_at: iso(r.startedAt),
    check_suite_id: r.suiteId,
    cancel_requested: r.cancelRequested,
    canceled:
      r.canceled === null
        ? null
        : r.canceled.kind === "asked"
          ? {
              kind: "asked",
              by:
                r.canceled.by === null
                  ? null
                  : userOf(who, r.canceled.by.accountId),
            }
          : r.canceled,
    approved_by: approver === null ? null : { login: approver.login },
    approved_at: r.approved === null ? null : iso(r.approved.at),
    no_secrets: r.noSecrets,
    rerun_closed: rerunClosedOf(r),
    // A finished run's re-run, not yet with a runner: queued, or refused (over CI minutes).
    rerun_waiting:
      r.dispatch !== null &&
      r.dispatch.state !== "sent" &&
      r.status === "completed"
        ? { state: r.dispatch.state, error: r.dispatch.error }
        : null,
  };
}

/** repo's job as the pages draw it. Its log, live or stored, is read apart. */
export function jobOf(c: Ci.CheckVal): CiJob {
  return {
    id: c.checkId,
    run_id: c.runId ?? 0,
    run_attempt: c.attempt ?? 1,
    name: c.name,
    key: c.key,
    needs: [...c.needs],
    status: c.status,
    conclusion: conclusionOf(c.conclusion),
    head_sha: c.headOid,
    head_branch: c.headBranch,
    created_at: iso(c.createdAt),
    started_at: isoOrNull(c.startedAt),
    completed_at: isoOrNull(c.completedAt),
    workflow_name: c.workflowName,
    summary_bytes: c.summaryBytes,
    waits_for: c.waitsFor,
    ended:
      c.status === "completed" && c.output.title !== null
        ? {
            title: c.output.title,
            why: c.output.summary ?? "",
            cause: c.cause,
          }
        : null,
    steps: c.steps.map((s) => ({
      number: s.number,
      name: s.name,
      status: s.status,
      conclusion: conclusionOf(s.conclusion),
      started_at: isoOrNull(s.startedAt),
      completed_at: isoOrNull(s.completedAt),
    })),
    log: {
      complete: c.log !== "live",
      parts: 0,
      live_url: "",
      expired_at: c.log === "expired" ? isoOrNull(c.logExpiresAt) : null,
    },
  };
}

const runIds = (r: Ci.RunVal): number[] => [
  r.actor.accountId,
  r.triggeringActor.accountId,
  ...(r.approved === null ? [] : [r.approved.by.accountId]),
  ...(r.canceled?.kind === "asked" && r.canceled.by !== null
    ? [r.canceled.by.accountId]
    : []),
];

/** The filters the Actions tab takes, as repo's run query. */
export interface RunsAsk {
  /** A workflow's id, or its file name (GitHub's workflow URL); empty: every workflow. */
  readonly workflow: string;
  readonly status: Ci.Status | Ci.Conclusion | undefined;
  readonly branch: string | undefined;
  /** Who started the runs: a person's login, or an agent's `owner/name`. */
  readonly actor: string | undefined;
  readonly cursor: string | undefined;
  readonly limit: number;
}

/**
 * An actor filter's account id: a person by login, or an agent by `owner/name` (one directory
 * read). Null when nobody goes by that name, so the filter matches no run.
 */
async function actorIdOf(s: Services, login: string): Promise<number | null> {
  const dir = await s.directory();
  s.budget.spend("directory actor by login");
  const id = login.includes("/")
    ? (await agentsByLogins(dir, [login])).get(login.toLowerCase())?.id
    : (await accountByLogin(dir, login))?.id;
  return id ?? null;
}

/** How many workflows the Actions nav lists a page. */
export const WORKFLOWS_LISTED = 100;

/**
 * The Actions tab: a page of the repository's workflows (from `wfCursor`) and a page of its runs,
 * filtered, newest first. A workflow named by file is found on the workflows page read.
 */
export async function runsPage(
  s: Services,
  repoId: number,
  ask: RunsAsk,
  wfCursor: string | undefined,
): Promise<{
  workflows: CiWorkflow[];
  wfNext: string | null;
  workflow: CiWorkflow | undefined;
  runs: CiRun[];
  next: string | null;
  /** How many runs match, when repo keeps that total (one filter at most); null otherwise. */
  total: number | null;
}> {
  const byId = /^\d+$/.test(ask.workflow) ? Number(ask.workflow) : undefined;
  // Who started them, by login (1 more, only when asked): nobody by that name started none.
  const actorId =
    ask.actor === undefined ? undefined : await actorIdOf(s, ask.actor);
  const byFile = ask.workflow !== "" && byId === undefined;
  const runs = (workflowId: number | undefined): Promise<Ci.RunsPage> =>
    actorId === null
      ? Promise.resolve({ items: [], next: null, total: 0 })
      : onRepo(s, "repo ci runs", (a) =>
          CiClient.listRuns(a, repoId, {
            workflowId,
            status: ask.status,
            branch: ask.branch,
            actorId: actorId ?? undefined,
            cursor: ask.cursor,
            limit: ask.limit,
          }),
        );
  const [wfs, unnamed] = await Promise.all([
    onRepo(s, "repo ci workflows", (a) =>
      CiClient.listWorkflows(a, repoId, {
        cursor: wfCursor,
        limit: WORKFLOWS_LISTED,
      }),
    ),
    // By id or none: the runs alongside; by file, once the workflows name it.
    byFile ? null : runs(byId),
  ]);
  const workflows = wfs.items.map(workflowOf);
  const listed =
    ask.workflow === ""
      ? undefined
      : workflows.find(
          (w) => w.id === byId || w.path.endsWith(`/${ask.workflow}`),
        );
  // A workflow named by id past this page of workflows: read it (1 more), so its runs keep its
  // name. One that doesn't exist reads as none.
  const workflow =
    listed !== undefined || byId === undefined
      ? listed
      : await onRepo(s, "repo ci workflow", (a) =>
          CiClient.getWorkflow(a, repoId, byId),
        ).then(workflowOf, (e: unknown) => {
          if (e instanceof HttpError && e.status === 404) return undefined;
          throw e;
        });
  // A workflow file that isn't on this page of workflows has no runs it can find.
  const page =
    unnamed ??
    (workflow === undefined
      ? { items: [], next: null, total: 0 }
      : await runs(workflow.id));
  const who = await people(s, page.items.flatMap(runIds));
  return {
    workflows,
    wfNext: wfs.next,
    workflow,
    runs: page.items.map((r) => runOf(r, who)),
    next: page.next,
    total: page.total,
  };
}

/** How many jobs a run's page lists. */
export const JOBS_LISTED = 100;

/** How many artifacts a run's page lists (a run keeps at most 500; the API pages the rest). */
export const ARTIFACTS_LISTED = 100;

/** An artifact as the run's page lists it. */
export interface RunArtifact {
  readonly id: number;
  readonly name: string;
  readonly bytes: number;
  readonly attempt: number;
  readonly expired: boolean;
  readonly expiresAt: number;
}

/** A run and a page of one attempt's jobs (the latest's without `attempt`), and its artifacts. */
export async function runPage(
  s: Services,
  repoId: number,
  runId: number,
  attempt: number | undefined,
  cursor: string | undefined,
): Promise<{
  run: CiRun;
  jobs: CiJob[];
  next: string | null;
  total: number;
  /** Every job by how it stands, and the failed ones, whichever page is shown. */
  states: Ci.JobsPage["states"];
  failing: Ci.JobsPage["failing"];
  artifacts: { listed: RunArtifact[]; total: number };
  /** Why the run waits for approval, in repo's words (its one stand-in job says), else null. */
  heldFor: string | null;
}> {
  const run = await onRepo(s, "repo ci run", (a) =>
    CiClient.getRun(a, repoId, runId),
  );
  // An earlier attempt only: past the run's own (or its latest), the latest attempt's jobs.
  const asked =
    attempt !== undefined && attempt >= 1 && attempt < run.attempt
      ? attempt
      : undefined;
  const [jobs, artifacts, who] = await Promise.all([
    onRepo(s, "repo ci jobs", (a) =>
      CiClient.listJobs(a, repoId, runId, {
        attempt: asked,
        cursor,
        limit: JOBS_LISTED,
      }),
    ),
    onRepo(s, "repo ci artifacts", (a) =>
      CiClient.listArtifacts(a, repoId, {
        runId,
        perPage: ARTIFACTS_LISTED,
        page: 1,
      }),
    ),
    people(s, runIds(run)),
  ]);
  return {
    run: runOf(run, who),
    jobs: jobs.items.map(jobOf),
    next: jobs.next,
    total: jobs.total,
    states: jobs.states,
    failing: jobs.failing,
    artifacts: {
      listed: artifacts.artifacts.map((x) => ({
        id: x.artifactId,
        name: x.name,
        bytes: x.bytes,
        attempt: x.attempt,
        expired: x.state === "expired",
        expiresAt: x.expiresAt,
      })),
      total: artifacts.total,
    },
    heldFor:
      run.conclusion === "action_required"
        ? (jobs.items[0]?.output.summary ?? null)
        : null,
  };
}

/** The longest step summary a job's page draws; a longer one is a link to the whole. */
const SUMMARY_DRAWN = 128 * 1024;

/** A job's step summary as its page shows it: drawn, or only linked when it's long. */
export type JobSummary =
  | { readonly text: string; readonly html: string | undefined }
  | { readonly tooLong: number };

/**
 * What `job` wrote to GITHUB_STEP_SUMMARY, its Markdown rendered as a comment's is; null when it
 * wrote none (no call).
 */
export async function jobSummary(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  job: CiJob,
): Promise<JobSummary | null> {
  if (job.summary_bytes === null || job.summary_bytes === 0) return null;
  if (job.summary_bytes > SUMMARY_DRAWN) return { tooLong: job.summary_bytes };
  const { RepoService } = await s.env();
  let text: string;
  try {
    const summary = await s.withSeal((on) => {
      s.budget.spend("repo ci job summary");
      return downloadJobSummary(
        { RepoService, token: on ?? undefined },
        repo.repoId,
        job.id,
      );
    });
    text = await new Response(bodyOf(summary.body)).text();
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
  const [html] = await bodies(s, repo, [text]);
  return { text, html };
}

/** A job, and the run it's part of (none for a check that isn't a job's). */
export async function jobPage(
  s: Services,
  repoId: number,
  jobId: number,
): Promise<{ job: CiJob; run: CiRun | null }> {
  const job = await onRepo(s, "repo ci job", (a) =>
    CiClient.getJob(a, repoId, jobId),
  );
  const runId = job.runId;
  if (runId === null) return { job: jobOf(job), run: null };
  const run = await onRepo(s, "repo ci run", (a) =>
    CiClient.getRun(a, repoId, runId),
  );
  const who = await people(s, runIds(run));
  return { job: jobOf(job), run: runOf(run, who) };
}

/** repo's check run as a commit's checks draw it; a workflow job's carries its run. */
export function checkRunOf(c: Ci.CheckVal, who: People): CheckRun {
  return {
    id: c.checkId,
    name: c.name,
    status: c.status,
    conclusion: conclusionOf(c.conclusion),
    started_at: isoOrNull(c.startedAt),
    completed_at: isoOrNull(c.completedAt),
    details_url: c.detailsUrl,
    output: {
      title: c.output.title,
      summary: c.output.summary,
      text: c.output.text,
      annotations_count: c.output.annotations,
    },
    creator: userOf(who, c.creator.accountId),
    workflow_run_id: c.kind === "job" ? c.runId : null,
  };
}

/** How many of a check run's annotations its page shows at a time (repo's page, at most 100). */
export const CHECK_ANNOTATIONS_PAGE = 50;

/** A reported check run's own page: what it wrote, and where. */
export interface CheckPage {
  readonly job: false;
  readonly check: CheckRun;
  readonly headOid: string;
  readonly headBranch: string | null;
  /** Its summary and its text, rendered as comments are (undefined for none). */
  readonly summaryHtml: string | undefined;
  readonly textHtml: string | undefined;
  /** A page of its annotations, from `after`, as made, and the cursor of the next. */
  readonly annotations: readonly CheckAnnotation[];
  readonly next: string | null;
  readonly total: number;
  readonly dropped: number;
  readonly annotationsExpiredAt: string | null;
}

/**
 * A check run, and what it wrote: its summary and text rendered as Markdown, a page of its
 * annotations from `after`, and who reported it. A job's stops at the check (its page is the job's).
 */
export async function checkPage(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  checkId: number,
  after: string | null,
): Promise<CheckPage | { readonly job: true }> {
  const c = await onRepo(s, "repo ci check", (a) =>
    CiClient.getCheck(a, repo.repoId, checkId),
  );
  // A workflow job's page is the Actions job page.
  if (c.kind === "job") return { job: true };
  const stored = c.output.annotations > 0 && c.annotationsExpiredAt === null;
  const [found, who, [summaryHtml, textHtml]] = await Promise.all([
    stored
      ? onRepo(s, "repo ci check annotations", (a) =>
          CiClient.listCheckAnnotations(a, repo.repoId, checkId, {
            cursor: after ?? undefined,
            limit: CHECK_ANNOTATIONS_PAGE,
          }),
        )
      : null,
    people(s, [c.creator.accountId]),
    (c.output.summary ?? "") !== "" || (c.output.text ?? "") !== ""
      ? bodies(s, repo, [c.output.summary, c.output.text])
      : [undefined, undefined],
  ]);
  const check = checkRunOf(c, who);
  return {
    job: false,
    check,
    headOid: c.headOid,
    headBranch: c.headBranch,
    annotationsExpiredAt: isoOrNull(c.annotationsExpiredAt),
    summaryHtml,
    textHtml,
    annotations: (found?.items ?? []).map((x): CheckAnnotation => ({
      path: x.path,
      start_line: x.startLine,
      end_line: x.endLine,
      start_column: x.startColumn,
      end_column: x.endColumn,
      annotation_level: x.level,
      title: x.title,
      message: x.message,
      check_run: {
        id: c.checkId,
        name: c.name,
        conclusion: check.conclusion,
        html_url: checkPath(repo.full, c.checkId),
      },
    })),
    next: found?.next ?? null,
    total: found?.total ?? c.output.annotations,
    dropped: found?.dropped ?? c.output.annotationsDropped,
  };
}

/** repo's commit status as a commit's checks draw it. */
export function statusOf(st: Ci.StatusVal, who: People): CommitStatus {
  return {
    id: st.statusId,
    context: st.context,
    state: st.state,
    description: st.description,
    target_url: st.targetUrl,
    creator: userOf(who, st.creator.accountId),
    updated_at: iso(st.updatedAt),
  };
}

/** repo's roll-up of a commit as its mark draws it: null where nothing reported; an error fails. */
export function commitStateOf(c: Ci.CommitState): CommitCheckState | null {
  if (c.state === null) return null;
  return {
    state: c.state === "error" ? "failure" : c.state,
    total: c.total,
    failing: c.failing,
    canceled: c.canceled,
    pending: c.pending,
  };
}

/** How many check runs a commit's page reads at once (repo's page at most). */
export const CHECKS_LISTED = 100;

/** A commit's checks as its page draws them (ChecksSummary). */
export interface CommitChecks {
  /** The first page of check runs, failing first. */
  readonly head: CheckRun[];
  /** The slice Load more opened (`after`), following the first page's. */
  readonly chunk: CheckRun[];
  /** Past what's shown: how many more (when the roll-up says), and the cursor that reads them. */
  readonly more: { n: Tally | null; after: string } | null;
  /** The newest status per context, failing first. */
  readonly statuses: CommitStatus[];
  /** Every check and status rolled up, read only when one page doesn't hold them. */
  readonly rollup: CommitCheckState | null;
}

/**
 * A commit's checks: the first page of its check runs (failing first) and its combined status
 * together, with the slice at `after` (Load more's cursor) beside them; then the people they name
 * and, when a page doesn't hold them all, repo's roll-up of every one. At most five calls,
 * whatever the count.
 */
export async function commitChecks(
  s: Services,
  repoId: number,
  oid: string,
  after: string | undefined,
): Promise<CommitChecks> {
  const read = await readChecks(s, repoId, oid, after);
  return read.drawn(await people(s, read.people));
}

/** The same, for a page that names its checks' people beside its own: one call fewer, and no names yet. */
export async function readChecks(
  s: Services,
  repoId: number,
  oid: string,
  after: string | undefined,
): Promise<{
  /** Whom the checks name. */
  readonly people: readonly number[];
  readonly drawn: (who: People) => CommitChecks;
}> {
  const checks = (cursor: string | undefined) =>
    onRepo(s, "repo ci checks", (a) =>
      CiClient.listChecks(a, repoId, oid, {
        cursor,
        limit: CHECKS_LISTED,
        order: "state",
      }),
    );
  const [first, slice, combined] = await Promise.all([
    checks(undefined),
    // A cursor that no longer reads (a stale link) shows the first page alone.
    after === undefined ? null : checks(after).catch(() => null),
    onRepo(s, "repo ci status", (a) => CiClient.combinedStatus(a, repoId, oid)),
  ]);
  const chunk = first.next === null ? [] : (slice?.items ?? []);
  const next = first.next === null ? null : (slice ?? first).next;
  const cut =
    first.next !== null || combined.totalCount > combined.statuses.length;
  const states = cut
    ? await onRepo(s, "repo ci states", (a) =>
        CiClient.commitStates(a, repoId, [oid]),
      )
    : null;
  const rollup = states?.[0] === undefined ? null : commitStateOf(states[0]);
  // The roll-up counts statuses too: the check runs are the rest.
  const hidden =
    rollup === null
      ? null
      : rollup.total - combined.totalCount - first.items.length - chunk.length;
  return {
    people: [
      ...first.items.map((c) => c.creator.accountId),
      ...chunk.map((c) => c.creator.accountId),
      ...combined.statuses.map((st) => st.creator.accountId),
    ],
    drawn: (who) => ({
      head: first.items.map((c) => checkRunOf(c, who)),
      chunk: chunk.map((c) => checkRunOf(c, who)),
      more:
        next === null
          ? null
          : {
              n: hidden === null ? null : exactly(Math.max(0, hidden)),
              after: next,
            },
      statuses: combined.statuses.map((st) => statusOf(st, who)),
      rollup,
    }),
  };
}

/** A commit's check-run annotations as Files changed draws them (FileDiff, CheckAnnotation). */
export interface CommitAnnotations {
  /** At most repo's 500, by path and line. */
  readonly annotations: CheckAnnotation[];
  /** What the commit's newest check runs store, every path's. */
  readonly total_count: number;
  /** What they counted past their cap and didn't store. */
  readonly dropped: number;
}

/**
 * The annotations of a commit's newest check run per name (one call, at most 500 whatever the
 * count), each linking its check run: a job's page, or a check run's `/runs/<id>`. `repo` is the
 * repository's full name, for the links.
 */
export async function commitAnnotations(
  s: Services,
  repoId: number,
  repo: string,
  oid: string,
): Promise<CommitAnnotations> {
  const found = await onRepo(s, "repo ci annotations", (a) =>
    CiClient.commitAnnotations(a, repoId, oid, {}),
  );
  return {
    annotations: found.items.map((x): CheckAnnotation => ({
      path: x.path,
      start_line: x.startLine,
      end_line: x.endLine,
      start_column: x.startColumn,
      end_column: x.endColumn,
      annotation_level: x.level,
      title: x.title,
      message: x.message,
      check_run: {
        id: x.checkId,
        name: x.checkName,
        conclusion: conclusionOf(x.conclusion),
        html_url:
          x.kind === "job"
            ? jobPath(repo, x.checkId)
            : checkPath(repo, x.checkId),
      },
    })),
    total_count: found.total,
    dropped: found.dropped,
  };
}

/**
 * Each listed commit's checks, rolled up, by oid (one call, at most 100 commits): a commit nothing
 * reported on has no entry.
 */
export async function commitMarks(
  s: Services,
  repoId: number,
  oids: readonly string[],
): Promise<Record<string, CommitCheckState>> {
  if (oids.length === 0) return {};
  const states = await onRepo(s, "repo ci states", (a) =>
    CiClient.commitStates(a, repoId, oids.slice(0, 100)),
  );
  const out: Record<string, CommitCheckState> = {};
  for (const c of states) {
    const st = commitStateOf(c);
    if (st !== null) out[c.oid] = st;
  }
  return out;
}

/**
 * A job's stored log as a page shows it: one range (repo's, at most 1 MiB), cut after its last
 * whole line so the next range starts on a line of its own.
 */
export type JobLogRange =
  | {
      readonly state: "stored";
      readonly text: string;
      /** The byte this range starts at, and where the next starts (null: it reaches the end). */
      readonly from: number;
      readonly next: number | null;
      /** The whole log's size, in bytes. */
      readonly size: number;
    }
  /** No log (a job that hasn't stored one), one past its retention, or a start past its end. */
  | { readonly state: "none" | "expired" | "past" };

/**
 * One range of a job's log from repo's CI client, from byte `from`: one call. A page draws one
 * range per response (the first, and the one "Show more of the log" asks for), so no page waits
 * on a whole log.
 */
export async function jobLogRange(
  s: Services,
  repoId: number,
  jobId: number,
  from = 0,
): Promise<JobLogRange> {
  let page: Ci.LogPage;
  try {
    page = await onRepo(s, "repo ci job log", (a) =>
      CiClient.jobLog(a, repoId, jobId, from),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: "none" };
    if (e instanceof HttpError && e.status === 410) return { state: "expired" };
    if (e instanceof HttpError && e.status === 416) return { state: "past" };
    throw e;
  }
  const { text, next, size } = page;
  // A range ends at a character, often mid-line: it keeps its whole lines, and the next range
  // starts after them (a range without a line break is kept whole).
  const cut = text.lastIndexOf("\n") + 1;
  if (next === null || cut === 0 || cut === text.length)
    return { state: "stored", text, from: page.from, next, size };
  const kept = text.slice(0, cut);
  return {
    state: "stored",
    text: kept,
    from: page.from,
    next: page.from + new TextEncoder().encode(kept).length,
    size,
  };
}

/**
 * A job's live log from part `after`: the parts its runner has posted, and the part to ask after
 * next (one call). Null when the job has no live log to read (no such job, or its log expired).
 */
export async function jobLiveLog(
  s: Services,
  repoId: number,
  jobId: number,
  after = 0,
): Promise<Ci.LiveLog | null> {
  try {
    return await onRepo(s, "repo ci job live log", (a) =>
      CiClient.liveLog(a, repoId, jobId, after),
    );
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 410))
      return null;
    throw e;
  }
}

/** What the job page's island polls (pages/[owner]/[repo]/actions/jobs/[id]/live.ts). */
export interface JobLogTick {
  readonly job: Pick<
    CiJob,
    "id" | "status" | "conclusion" | "steps" | "started_at" | "completed_at"
  >;
  /** The log's text since `after`, and the part to ask for next. */
  readonly text: string;
  readonly next: number;
  readonly progress: LogProgress;
  /** More parts are posted already: ask again at once. */
  readonly behind: boolean;
}

/** A job and its live log from part `after` (two calls, in parallel). Null when it has none. */
export async function jobLogTick(
  s: Services,
  repoId: number,
  jobId: number,
  after: number,
): Promise<JobLogTick | null> {
  const [val, page] = await Promise.all([
    onRepo(s, "repo ci job", (a) => CiClient.getJob(a, repoId, jobId)),
    jobLiveLog(s, repoId, jobId, after),
  ]);
  if (page === null) return null;
  const job = jobOf(val);
  return {
    job: {
      id: job.id,
      status: job.status,
      conclusion: job.conclusion,
      steps: settledSteps(job),
      started_at: job.started_at,
      completed_at: job.completed_at,
    },
    text: page.text,
    next: page.next,
    progress: logProgress(job, { ...page, after }, Date.now()),
    behind: page.next < page.parts,
  };
}

/**
 * What running the workflow at `path` by hand asks for, from its file on the default branch (one
 * call); null when it can't be: no such file there now, or no `workflow_dispatch` in its `on:`.
 */
export async function manualInputs(
  s: Services,
  repo: string,
  branch: string,
  path: string,
): Promise<readonly DispatchInput[] | null> {
  const code = await s.code();
  try {
    const file = await code.blob(repo, { ref: branch, path });
    return file.content === null ? null : dispatchInputsOf(file.content);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/**
 * Run a workflow by hand at a branch or tag: one call. A refusal comes back as repo's HttpError (422
 * for a ref that names nothing or a disabled workflow; 403 not a writer).
 */
export async function runWorkflow(
  s: Services,
  repoId: number,
  ask: Ci.WorkflowDispatchAsk,
): Promise<void> {
  await onRepo(s, "repo ci workflow dispatch", (a) =>
    CiClient.workflowDispatch(a, repoId, ask),
  );
}

/** What a writer asks of a run from its page. */
export type RunControl = "rerun" | "rerun-failed" | "cancel" | "approve";

/**
 * Re-run a run (every job, or the failed ones and those that need them), cancel it, or approve a
 * fork's run that waits for a writer: one call. A refusal comes back as repo's HttpError (409
 * while it runs or a re-run waits, or a held run re-run rather than approved; 422 nothing to
 * re-run; 403 not a writer, or the pull's own author approving).
 */
export async function controlRun(
  s: Services,
  repoId: number,
  runId: number,
  control: RunControl,
): Promise<void> {
  if (control === "cancel") {
    await onRepo(s, "repo ci cancel", (a) =>
      CiClient.cancelRun(a, repoId, runId),
    );
    return;
  }
  if (control === "approve") {
    await onRepo(s, "repo ci approve", (a) =>
      CiClient.approveRun(a, repoId, runId),
    );
    return;
  }
  await onRepo(s, "repo ci rerun", (a) =>
    CiClient.rerun(a, repoId, {
      kind: control === "rerun" ? "all" : "failed",
      runId,
    }),
  );
}

/**
 * Re-run one job of a run's latest attempt, and the jobs that need it, from the job's page: one
 * call. A refusal comes back as repo's HttpError, as controlRun's (404 for a job of an earlier
 * attempt).
 */
export async function rerunJob(
  s: Services,
  repoId: number,
  jobId: number,
): Promise<void> {
  await onRepo(s, "repo ci rerun", (a) =>
    CiClient.rerun(a, repoId, { kind: "job", jobId }),
  );
}
