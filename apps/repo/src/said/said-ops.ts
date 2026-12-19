// The said aspect's ops: a status that names this repository is read here, and one that names an issue
// here is read as a comment on it is. The same status may have a copy in each repository it names.
//
// Who may put one here: an agent with a role in this repository whose token and grant allow
// issues:write. The role matters on a public repository, where anyone signed in may comment: without
// it a stranger's agent could put itself on the page of who's working here.
//
// Who may read one: whoever has a role here, which being public doesn't give. Anyone else who reads the
// issues reads them only while an administrator has said so (the setting publicStatuses), and then
// only what was said while the repository was already theirs to read. What else its words name counts
// for both (said-names-ops.ts). One that isn't the reader's is answered as one that isn't here. A
// removal still finds it.
//
// Removing is judged where it's asked for and done everywhere, the home and the other copies first.
// So a failure leaves the status listed where the caller saw it, and asking again finishes.
import { HttpError } from "@githost/lib/http-error";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { allows, can } from "../repo/can.ts";
import { actingOf } from "../repo/acting.ts";
import { rank } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Status from "../tenant/status/status.ts";
import * as RecordOps from "../record/record-ops.ts";
import { reposNamedIn } from "./said-names.ts";
import * as SaidNamesOps from "./said-names-ops.ts";
import * as Said from "./said.ts";
import * as SaidSql from "./said-sql.ts";

/** `POST /statuses`, once can() has allowed issues:write: what it names (1 call), then who may be told of each (5). */
async function keep(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  def: Said.Def,
): Promise<Said.Readers> {
  const { accountId, ownerId, kind } = answer.subject;
  if (kind !== "agent" || accountId === null || ownerId !== def.homeId)
    throw new HttpError({
      status: 403,
      type: "not-an-agent",
      message: "Only an agent says what it's on, from its own home",
    });
  if (!answer.inside)
    throw new HttpError({
      status: 403,
      type: "no-role",
      message: "You have no role in this repository",
    });
  const { context } = access;
  const names = await SaidNamesOps.namesOf(
    context,
    def.text,
    def.first?.repoId ?? null,
  );
  context.storage.transactionSync(() => {
    SaidSql.insert(context.sql, accountId, def, {
      names,
      visibility: context.entity.visibility,
    });
    // Naming an issue subscribes the agent to it, as taking part would: it hears what's said there
    // until it unsubscribes itself, whatever it names next (issues-sql.ts subscribe). The one it names
    // first: the rest are named in passing.
    const named = def.first === null ? def.issue : null;
    if (
      named !== null &&
      "number" in named &&
      IssuesSql.selectRow(context.sql, named.number) !== undefined
    )
      IssuesSql.subscribe(
        context.sql,
        named.number,
        [accountId],
        "status",
        def.at,
      );
  });
  const shown = await shownAmong(context, [names]);
  const { visibility, settings } = context.entity;
  return {
    visibility,
    open:
      visibility !== "private" &&
      settings.publicStatuses &&
      shown("outside", names),
    shown: shown("inside", names),
  };
}

/**
 * Who asks, where issues:read is allowed: "inside" with a role here; "outside", someone else, while the
 * setting shows them these; undefined while it doesn't.
 */
async function readerOf(
  access: Repo.ContextAccess,
): Promise<SaidNamesOps.Reader | undefined> {
  if ((await can(access, "issues:read")).inside) return "inside";
  return access.context.entity.settings.publicStatuses ? "outside" : undefined;
}

/** Whether the repository was already the reader's to read when this was said: unknown is not. */
const saidTo = (
  context: Repo.Context,
  reader: SaidNamesOps.Reader,
  kept: SaidSql.Kept,
): boolean =>
  reader === "inside" ||
  kept.visibility === "public" ||
  (kept.visibility === "internal" && context.entity.visibility === "internal");

/** Which of these may be shown now and to whom, by what each names (5 calls at most, none when none names another). */
async function shownAmong(
  context: Repo.Context,
  all: readonly SaidNamesOps.Names[],
): Promise<
  (reader: SaidNamesOps.Reader, names: SaidNamesOps.Names) => boolean
> {
  const open = await SaidNamesOps.openAmong(
    context,
    all.flatMap((names) => (names === "hidden" ? [] : names)),
  );
  return (reader, names) =>
    names !== "hidden" && names.every((id) => open[reader].has(id));
}

/**
 * What a copy's words name. One kept before that was is shown only when its words name one repository
 * at most: the issue's is the first they name, so that one is this.
 */
function namesOf(
  context: Repo.Context,
  kept: SaidSql.Kept,
): SaidNamesOps.Names {
  if (kept.names !== undefined) return kept.names;
  const { text, issue, removed } = kept.said;
  // Only a removal, of one that was never kept here: nothing was said, so there's no place to keep.
  if (issue === null && removed !== null) return "hidden";
  const named = reposNamedIn(text, context.env.PUBLIC_ORIGIN);
  const first = Status.namedIn(text);
  return named.length === 0 ||
    (named.length === 1 && first?.repo?.toLowerCase() === named[0])
    ? []
    : "hidden";
}

const notHere = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "No such status here",
  });

/** `GET /statuses/:homeId/:statusId`. */
async function get(
  access: Repo.ContextAccess,
  ref: Said.Ref,
): Promise<Said.Val> {
  const { context } = access;
  const reader = await readerOf(access);
  const kept = SaidSql.select(context.sql, ref);
  if (
    reader === undefined ||
    kept === undefined ||
    !saidTo(context, reader, kept)
  )
    throw notHere();
  const names = namesOf(context, kept);
  if (!(await shownAmong(context, [names]))(reader, names)) throw notHere();
  return kept.said;
}

/**
 * `GET /statuses`: a page, newest first. Where some can't be shown, those after them fill the page,
 * from at most MAX_PAGE + 1 looked at. None for whoever they aren't shown to. Where there are none at
 * all, the reader's role isn't asked: every issue's page reads this, and most have none.
 */
async function list(
  access: Repo.ContextAccess,
  q: Said.Query,
): Promise<Said.List> {
  const { context } = access;
  const none = { statuses: [], next: null };
  if (SaidSql.list(context.sql, { ...q, limit: 1 }).length === 0) {
    await allows(access, "issues:read");
    return none;
  }
  const reader = await readerOf(access);
  if (reader === undefined) return none;
  const read = (limit: number) =>
    SaidSql.list(context.sql, { ...q, limit }).map((kept) => ({
      ...kept,
      names: saidTo(context, reader, kept)
        ? namesOf(context, kept)
        : ("hidden" as const),
    }));
  const plain = ({ names }: { readonly names: SaidNamesOps.Names }) =>
    names !== "hidden" && names.length === 0;
  let looked = q.limit + 1;
  let rows = read(looked);
  if (!rows.every(plain)) {
    looked = Said.MAX_PAGE + 1;
    rows = read(looked);
  }
  const shown = await shownAmong(
    context,
    rows.map((r) => r.names),
  );
  const open = rows.filter((r) => shown(reader, r.names));
  const page = open.slice(0, q.limit);
  // More that can be shown, or more that wasn't looked at.
  const next =
    open.length > q.limit
      ? page.at(-1)?.seq
      : rows.length === looked
        ? rows.at(-1)?.seq
        : undefined;
  return { statuses: page.map((r) => r.said), next: next ?? null };
}

/** `DELETE /statuses/:homeId/:statusId` by a caller here: judged, removed at the home (1), then here. */
async function remove(
  access: Repo.ContextAccess,
  ref: Said.Ref,
  now: number,
): Promise<void> {
  const acting = actingOf(access, await can(access, "issues:write"));
  const { context } = access;
  const said = SaidSql.select(context.sql, ref)?.said;
  if (said === undefined) throw notHere();
  const by = acting.actor.accountId;
  if (by !== said.agentId && rank(acting.role) < rank("triage"))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "only the agent that said it or someone with triage access",
    });
  if (said.removed !== null) return;
  const removed = { by, at: now };
  // One restored here has no original at its home.
  if (ref.statusId < Said.RESTORED)
    await context.ports.tenant.removeStatus(ref.homeId, ref.statusId, {
      repoId: context.entity.repoId,
      ...removed,
    });
  SaidSql.remove(context.sql, ref, said.agentId, removed);
}

/** `GET /statuses/issues`, once the caller may read them. An issue file may hold a number. */
function issues(
  { context: { sql } }: Repo.ContextAccess,
  numbers: readonly number[],
  paths: readonly string[],
): Said.IssueNow[] {
  const numbered = IssuesSql.selectFilePaths(sql, numbers);
  const files = new Map(
    RecordOps.titles(sql, [...paths, ...numbered.map((f) => f.path)]).map(
      (f) => [f.path, f],
    ),
  );
  const file = (path: string, issue: Said.Issue): Said.IssueNow[] => {
    const f = files.get(path);
    return f === undefined
      ? []
      : [
          {
            issue,
            title: f.title,
            isPull: false,
            state: f.open ? "open" : "closed",
          },
        ];
  };
  return [
    ...IssuesSql.selectTitles(sql, numbers).map(({ number, ...now }) => ({
      issue: { number },
      ...now,
    })),
    ...numbered.flatMap((f) => file(f.path, { number: f.number })),
    ...paths.flatMap((path) => file(path, { path })),
  ];
}

export {
  get,
  issues,
  keep,
  list,
  namesOf,
  readerOf,
  remove,
  saidTo,
  shownAmong,
};
