// The said aspect's ops: a status that names an issue here is read as a comment on it is.
//
// Who may put one here: an agent with a role in this repository whose token and grant allow
// issues:write. The role matters on a public repository, where anyone signed in may comment: without
// it a stranger's agent could put itself on the page of who's working here.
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
import * as RecordOps from "../record/record-ops.ts";
import * as Said from "./said.ts";
import * as SaidSql from "./said-sql.ts";

/** `POST /statuses`, once can() has allowed issues:write. */
function keep(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  def: Said.Def,
): Said.Readers {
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
  context.storage.transactionSync(() => {
    SaidSql.insert(context.sql, accountId, def);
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
  return { visibility: context.entity.visibility };
}

/** `GET /statuses/:homeId/:statusId`, once issues:read is allowed. */
function get(access: Repo.ContextAccess, ref: Said.Ref): Said.Val {
  const said = SaidSql.select(access.context.sql, ref);
  if (said === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such status here",
    });
  return said;
}

/** `DELETE /statuses/:homeId/:statusId` by a caller here: judged, removed at the home (1), then here. */
async function remove(
  access: Repo.ContextAccess,
  ref: Said.Ref,
  now: number,
): Promise<void> {
  const acting = actingOf(access, await can(access, "issues:write"));
  const { context } = access;
  const said = get(access, ref);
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

/**
 * One of a status's guesses has an answer, or none any more: `answer` is this repository's own, or
 * from its agent's home when `elsewhere` holds it. Nothing where the status isn't here, or is another
 * agent's. Local.
 */
function answered(
  context: Repo.Context,
  ref: Said.Ref,
  guess: { readonly agentId: number; readonly n: number },
  answer: Pick<Said.Answered, "at" | "path" | "byId"> | null,
  elsewhere: boolean,
): void {
  const said = SaidSql.select(context.sql, ref);
  if (said === undefined || said.agentId !== guess.agentId) return;
  context.storage.transactionSync(() => {
    SaidSql.markAnswered(context.sql, said, guess.n, answer, elsewhere);
  });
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

export { answered, get, issues, keep, remove };
