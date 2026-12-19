// The said aspect's ops: a status that names an issue here is read as a comment on it is.
//
// Who may put one here: an agent with a role in this repository whose token and grant allow
// issues:write. The role matters on a public repository, where anyone signed in may comment: without
// it a stranger's agent could put itself on the page of who's working here.
//
// Who may read one: whoever reads the issues, and only while every other repository its words name is
// public (said-names-ops.ts), whoever asks. One that isn't is answered as one that isn't here. A
// removal still finds it.
//
// Removing is judged where it's asked for and done in both places, the other one first. So a failure
// leaves the status listed where the caller saw it, and asking again finishes.
import { HttpError } from "@githost/lib/http-error";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { can } from "../repo/can.ts";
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

/** `POST /statuses`, once can() has allowed issues:write: what it names (3 calls), then whether each is public (5). */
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
  const names = await SaidNamesOps.namesOf(context, def.text);
  context.storage.transactionSync(() => {
    SaidSql.insert(context.sql, accountId, def, names);
    // Naming an issue subscribes the agent to it, as taking part would: it hears what's said there
    // until it unsubscribes itself, whatever it names next (issues-sql.ts subscribe).
    const named = def.issue;
    if (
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
  return { visibility: context.entity.visibility, shown: shown(names) };
}

/** Which of these may be shown now, by what each names (5 calls at most, none when none names another). */
async function shownAmong(
  context: Repo.Context,
  all: readonly SaidNamesOps.Names[],
): Promise<(names: SaidNamesOps.Names) => boolean> {
  const open = await SaidNamesOps.publicAmong(
    context,
    all.flatMap((names) => (names === "hidden" ? [] : names)),
  );
  return (names) => names !== "hidden" && names.every((id) => open.has(id));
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
  const { text } = kept.said;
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

/** `GET /statuses/:homeId/:statusId`, once issues:read is allowed (5 calls at most). */
async function get(
  access: Repo.ContextAccess,
  ref: Said.Ref,
): Promise<Said.Val> {
  const { context } = access;
  const kept = SaidSql.select(context.sql, ref);
  if (kept === undefined) throw notHere();
  const names = namesOf(context, kept);
  if (!(await shownAmong(context, [names]))(names)) throw notHere();
  return kept.said;
}

/**
 * `GET /statuses`, once issues:read is allowed: a page, newest first (5 calls at most). Where some
 * can't be shown, those after them fill the page, from at most MAX_PAGE + 1 looked at.
 */
async function list(
  access: Repo.ContextAccess,
  q: Said.Query,
): Promise<Said.List> {
  const { context } = access;
  const read = (limit: number) =>
    SaidSql.list(context.sql, { ...q, limit }).map((kept) => ({
      ...kept,
      names: namesOf(context, kept),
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
  const open = rows.filter((r) => shown(r.names));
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
    return f === undefined ? [] : [{ issue, title: f.title, open: f.open }];
  };
  return [
    ...IssuesSql.selectTitles(sql, numbers).map(({ number, title, open }) => ({
      issue: { number },
      title,
      open,
    })),
    ...numbered.flatMap((f) => file(f.path, { number: f.number })),
    ...paths.flatMap((path) => file(path, { path })),
  ];
}

export { get, issues, keep, list, remove };
