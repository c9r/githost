// The ci aspect's check and status writes. Each runs in one transactionSync, with no await between
// its checks and its write: it records its event and, when what counts at a head changed, tells the
// merge aspects (MergeQueueOps.checksChanged, which calls MergeOps'), in the same transaction.
import * as ActsSql from "../acts/acts-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import * as RecordEvent from "../events/record.ts";
import { decidingClaims } from "../repo/can.ts";
import type * as Issues from "../issues/issues.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import type * as Repo from "../repo/repo.ts";
import { isWebUrl } from "../repo/web-url.ts";
import type * as Ci from "./ci.ts";
import * as CiSql from "./ci-sql.ts";

/** GitHub's bound: statuses per commit and context. */
const MAX_STATUSES_PER_CONTEXT = 1000;
/** Names and contexts, at most (GitHub's check run name). */
const MAX_NAME = 255;
/** A check run's output text fields, at most (GitHub's 65535). */
const MAX_OUTPUT = 65_535;
/** A details or target URL, at most. */
const MAX_URL = 2048;
/** A check run's external id or a status's description, at most. */
const MAX_TEXT = 1024;
/** A check run's external id, at most (main's 255). */
const MAX_EXTERNAL_ID = 255;
/** A check run's output.title, at most (main's 1024). */
const MAX_OUTPUT_TITLE = 1024;
/**
 * Check runs posted through the API at one commit, at most: a workflow's jobs are bounded by their
 * runs (MAX_JOBS each), so only someone's API posts could grow a commit's checks without end.
 */
const MAX_CHECKS_PER_COMMIT = 1000;
/** Statuses at one commit, every context's together, at most (MAX_STATUSES_PER_CONTEXT is each's). */
const MAX_STATUSES_PER_COMMIT = 1000;

/** Annotations one write adds, at most (GitHub's 50 a request). */
const MAX_ANNOTATIONS_PER_WRITE = 50;
/** An annotation's path, at most (main's). */
const MAX_ANNOTATION_PATH = 1024;
/** An annotation's title, at most (GitHub's). */
const MAX_ANNOTATION_TITLE = 255;
const ANNOTATION_LEVELS: readonly Ci.AnnotationLevel[] = [
  "notice",
  "warning",
  "failure",
];

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: `${field} ${message}`,
  });
};

const isOid = (v: string): boolean => /^[0-9a-f]{40}$/.test(v);

function oidOf(v: string | undefined, field: string): Repo.Oid {
  if (v === undefined || !isOid(v))
    return invalid(field, "must be a full commit id (40 hex digits)");
  return v;
}

/** An optional text field, at most `max` characters. */
function textOf(
  v: string | undefined,
  field: string,
  max: number,
): string | undefined {
  if (v !== undefined && v.length > max)
    return invalid(field, `is longer than ${String(max)} characters`);
  return v;
}

/** An optional address, which becomes a link: http or https, or "" for none. */
function urlOf(v: string | undefined, field: string): string | undefined {
  const url = textOf(v, field, MAX_URL);
  if (url !== undefined && url !== "" && !isWebUrl(url))
    return invalid(field, "must be an http or https URL");
  return url;
}

function nameOf(v: string | undefined, field: string): string {
  if (v === undefined || v.trim() === "") return invalid(field, "is required");
  if (v.length > MAX_NAME)
    return invalid(field, `is longer than ${String(MAX_NAME)} characters`);
  return v;
}

/** A line or column: a positive whole number, or undefined when absent. */
function lineOf(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1)
    return invalid(field, "must be a positive integer");
  return v;
}

/** An annotation's optional text: a string of at most `max` characters, or undefined. */
function annotationTextOf(
  v: unknown,
  field: string,
  max: number,
): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return invalid(field, "must be a string");
  return textOf(v, field, max);
}

/** One annotation as GitHub's API takes it, strictly (main's annotation(v, true)). */
function annotationOf(v: unknown, at: number): Ci.AnnotationWrite {
  const field = (name: string): string =>
    "output.annotations[" + String(at) + "]." + name;
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return invalid(
      "output.annotations[" + String(at) + "]",
      "must be an object",
    );
  const a = new Map<string, unknown>(Object.entries(v));
  const raw = a.get("path");
  const path = typeof raw === "string" ? raw.replace(/^\.?\/+/, "") : "";
  if (path === "")
    return invalid(field("path"), "is required (a file in the repository)");
  textOf(path, field("path"), MAX_ANNOTATION_PATH);
  const startLine =
    lineOf(a.get("startLine"), field("startLine")) ??
    invalid(field("startLine"), "is required");
  const endLine =
    lineOf(a.get("endLine"), field("endLine")) ??
    invalid(field("endLine"), "is required");
  if (endLine < startLine) invalid(field("endLine"), "is before startLine");
  const level = a.get("level");
  const known = ANNOTATION_LEVELS.find((l) => l === level);
  if (known === undefined)
    invalid(field("level"), "must be one of " + ANNOTATION_LEVELS.join(", "));
  const message = annotationTextOf(
    a.get("message"),
    field("message"),
    MAX_OUTPUT,
  );
  if (message === undefined || message === "")
    return invalid(field("message"), "is required");
  // Columns only on one line (GitHub ignores them otherwise), in order.
  const oneLine = startLine === endLine;
  const sc = lineOf(a.get("startColumn"), field("startColumn"));
  const ec = lineOf(a.get("endColumn"), field("endColumn"));
  const [startColumn, endColumn] = !oneLine
    ? [undefined, undefined]
    : sc !== undefined && ec !== undefined && ec < sc
      ? [ec, sc]
      : [sc, ec];
  return {
    path,
    startLine,
    endLine,
    startColumn,
    endColumn,
    level: known ?? "notice",
    title: annotationTextOf(
      a.get("title"),
      field("title"),
      MAX_ANNOTATION_TITLE,
    ),
    message,
    rawDetails: annotationTextOf(
      a.get("rawDetails"),
      field("rawDetails"),
      MAX_OUTPUT,
    ),
  };
}

/**
 * A write's `output.annotations`: at most MAX_ANNOTATIONS_PER_WRITE, each valid, else 422 (main's
 * apiAnnotations). Paths lose a leading `./` or `/`; columns on more than one line are dropped, and
 * reversed ones swapped. [] when absent.
 */
function annotationsOf(v: unknown): Ci.AnnotationWrite[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v))
    return invalid("output.annotations", "must be an array");
  if (v.length > MAX_ANNOTATIONS_PER_WRITE)
    return invalid(
      "output.annotations",
      "has more than " +
        String(MAX_ANNOTATIONS_PER_WRITE) +
        "; add more with further updates",
    );
  return v.map((a: unknown, i) => annotationOf(a, i));
}

function outputOf(
  o: Ci.CheckOutputWrite | undefined,
  before: Ci.CheckOutput | null,
): Ci.CheckOutput {
  for (const [k, v] of Object.entries(o ?? {}))
    if (typeof v === "string" && v.length > MAX_OUTPUT)
      invalid("output." + k, `is longer than ${String(MAX_OUTPUT)} characters`);
  // An output carries its title and summary, as GitHub's and main's do.
  if (o !== undefined) {
    if (o.title === undefined)
      invalid("output.title", "is required with an output");
    if (o.summary === undefined)
      invalid("output.summary", "is required with an output");
    textOf(o.title, "output.title", MAX_OUTPUT_TITLE);
  }
  return {
    title: o?.title ?? before?.title ?? null,
    summary: o?.summary ?? before?.summary ?? null,
    text: o?.text ?? before?.text ?? null,
    annotations: before?.annotations ?? 0,
    annotationsDropped: before?.annotationsDropped ?? 0,
  };
}

/** A check run with its annotation counts as its append left them. */
const withAnnotations = (
  c: Ci.CheckVal,
  counts: CiSql.AnnotationCounts,
): Ci.CheckVal => ({ ...c, output: { ...c.output, ...counts } });

/**
 * A check run's status and conclusion, as GitHub settles them: a conclusion completes it; completed
 * needs a conclusion; completedAt defaults to now when it completes.
 */
function settle(
  status: Ci.Status | undefined,
  conclusion: Ci.Conclusion | undefined,
  before: Ci.CheckVal | null,
): { status: Ci.Status; conclusion: Ci.Conclusion | null } {
  const c = conclusion ?? before?.conclusion ?? null;
  const s =
    conclusion !== undefined
      ? "completed"
      : (status ?? before?.status ?? "queued");
  if (s === "completed" && c === null)
    return invalid("conclusion", "is required when the status is completed");
  return { status: s, conclusion: s === "completed" ? c : null };
}

const subjectOf = (c: Ci.CheckVal) => ({
  kind: "check" as const,
  id: String(c.checkId),
});

const payloadOf = (c: Ci.CheckVal) => ({
  name: c.name,
  headOid: c.headOid,
  status: c.status,
  conclusion: c.conclusion,
});

/**
 * A check run or status posted through the API is noted with its poster's login (the seal's, as
 * they posted it), which a required_check_source blocker names. A workflow's token has none.
 */
function reporterOf(
  access: Repo.ContextAccess,
  posted: { readonly checkId: number } | { readonly statusId: number },
): void {
  const c = decidingClaims(access.claims);
  if (c?.kind === "user" || c?.kind === "agent" || c?.kind === "connector")
    CiSql.noteReporter(access.context.sql, posted, c.login);
}

/** POST /ci/checks: a check run at a commit, by its creator. */
function createCheck(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  write: Ci.CheckWrite,
  now: number,
): Ci.CheckVal {
  const headOid = oidOf(write.headOid, "headOid");
  const name = nameOf(write.name, "name");
  const { status, conclusion } = settle(write.status, write.conclusion, null);
  const output = outputOf(write.output, null);
  const detailsUrl = urlOf(write.detailsUrl, "detailsUrl");
  const externalId = textOf(write.externalId, "externalId", MAX_EXTERNAL_ID);
  const annotations = annotationsOf(write.output?.annotations);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const { n } = context.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_checks WHERE head_oid = ? AND kind = 'check' LIMIT ?)",
        headOid,
        MAX_CHECKS_PER_COMMIT,
      )
      .one();
    if (n >= MAX_CHECKS_PER_COMMIT)
      invalid(
        "headOid",
        `has ${String(MAX_CHECKS_PER_COMMIT)} check runs already`,
      );
    const inserted = CiSql.insertCheck(
      context.sql,
      context.entity.repoId,
      {
        kind: "check",
        headOid,
        headBranch: null,
        name,
        creator: acting.actor,
        status,
        conclusion,
        detailsUrl: detailsUrl ?? null,
        externalId: externalId ?? null,
        startedAt: write.startedAt ?? (status === "queued" ? null : now),
        completedAt: status === "completed" ? (write.completedAt ?? now) : null,
        output,
      },
      now,
    );
    reporterOf(access, inserted);
    const made = withAnnotations(
      inserted,
      CiSql.appendAnnotations(context.sql, inserted.checkId, annotations, now),
    );
    RecordEvent.event(
      context,
      {
        type:
          made.status === "completed" ? "checks.completed" : "checks.created",
        actor: acting.actor,
        subject: subjectOf(made),
        payload: payloadOf(made),
      },
      now,
      { act: ActsSql.put(context.sql, acting.act) },
    );
    MergeQueueOps.checksChanged(
      access,
      MergeQueuePath.domainPath,
      headOid,
      now,
    );
    return made;
  });
}

/** PATCH /ci/checks/:id: by its creator only (GitHub: the app that created it). */
function updateCheck(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  checkId: number,
  write: Ci.CheckWrite,
  now: number,
): Ci.CheckVal {
  const annotations = annotationsOf(write.output?.annotations);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const before =
      CiSql.selectCheck(context.sql, context.entity.repoId, checkId) ??
      notFound(checkId);
    if (
      before.kind !== "check" ||
      before.creator.accountId !== acting.actor.accountId
    )
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "only the check run's creator updates it",
      });
    if (write.name !== undefined && write.name !== before.name)
      invalid("name", "can't change: report a new check run");
    if (write.headOid !== undefined && write.headOid !== before.headOid)
      invalid("headOid", "can't change: report a new check run");
    const { status, conclusion } = settle(
      write.status,
      write.conclusion,
      before,
    );
    const updated = CiSql.updateCheck(
      context.sql,
      context.entity.repoId,
      before,
      {
        status,
        conclusion,
        detailsUrl: urlOf(write.detailsUrl, "detailsUrl") ?? before.detailsUrl,
        externalId:
          textOf(write.externalId, "externalId", MAX_EXTERNAL_ID) ??
          before.externalId,
        startedAt:
          write.startedAt ??
          before.startedAt ??
          (status === "queued" ? null : now),
        completedAt:
          status === "completed"
            ? (write.completedAt ?? before.completedAt ?? now)
            : null,
        output: outputOf(write.output, before.output),
      },
      now,
    );
    // Appended to those it has (GitHub's), in the same transaction as the update.
    const after = withAnnotations(
      updated,
      CiSql.appendAnnotations(context.sql, updated.checkId, annotations, now),
    );
    const completed =
      after.status === "completed" && before.status !== "completed";
    if (completed)
      RecordEvent.event(
        context,
        {
          type: "checks.completed",
          actor: acting.actor,
          subject: subjectOf(after),
          payload: payloadOf(after),
        },
        now,
        { act: ActsSql.put(context.sql, acting.act) },
      );
    if (
      CiSql.checkRank(after.status, after.conclusion) !==
      CiSql.checkRank(before.status, before.conclusion)
    )
      MergeQueueOps.checksChanged(
        access,
        MergeQueuePath.domainPath,
        after.headOid,
        now,
      );
    return after;
  });
}

const notFound = (checkId: number): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "check run " + String(checkId) + " not found",
  });
};

/** POST /ci/statuses/:oid: a commit status, appended; the newest per context counts. */
function createStatus(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  oid: string,
  create: Ci.StatusCreate,
  now: number,
): Ci.StatusVal {
  const at = oidOf(oid, "sha");
  const context = nameOf(create.context ?? "default", "context");
  const description = textOf(create.description, "description", MAX_TEXT);
  const targetUrl = urlOf(create.targetUrl, "targetUrl");
  const { context: ctx } = access;
  return ctx.storage.transactionSync(() => {
    const all = ctx.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_statuses WHERE oid = ? LIMIT ?)",
        at,
        MAX_STATUSES_PER_COMMIT,
      )
      .one().n;
    if (all >= MAX_STATUSES_PER_COMMIT)
      invalid("sha", `has ${String(MAX_STATUSES_PER_COMMIT)} statuses already`);
    const { n } = ctx.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_statuses WHERE oid = ? AND context = ? LIMIT ?)",
        at,
        context,
        MAX_STATUSES_PER_CONTEXT,
      )
      .one();
    if (n >= MAX_STATUSES_PER_CONTEXT)
      invalid(
        "context",
        `has ${String(MAX_STATUSES_PER_CONTEXT)} statuses at this commit already`,
      );
    const made = CiSql.insertStatus(
      ctx.sql,
      ctx.entity.repoId,
      {
        oid: at,
        context,
        state: create.state,
        description: description ?? null,
        targetUrl: targetUrl ?? null,
        creator: acting.actor,
      },
      now,
    );
    reporterOf(access, made);
    RecordEvent.event(
      ctx,
      {
        type: "statuses.created",
        actor: acting.actor,
        subject: { kind: "status", id: String(made.statusId) },
        payload: { oid: at, context, state: made.state },
      },
      now,
      { act: ActsSql.put(ctx.sql, acting.act) },
    );
    MergeQueueOps.checksChanged(access, MergeQueuePath.domainPath, at, now);
    return made;
  });
}

export {
  MAX_ANNOTATIONS_PER_WRITE,
  MAX_STATUSES_PER_CONTEXT,
  MAX_STATUSES_PER_COMMIT,
  MAX_CHECKS_PER_COMMIT,
  createCheck,
  updateCheck,
  createStatus,
  annotationsOf,
  oidOf,
};
