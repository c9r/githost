// The record's writes (R3): a project, an issue file, a comment file, an issue's front matter and a
// comment's removal, each one commit on the default branch as the caller, through the commits
// aspect (CommitsOps.commitFiles: can()'s contents:write and the caller's path grants, protection,
// the payer's reserve). A new file's name is chosen free in the index, and its edit carries `base:
// null`, so a file that appeared meanwhile is a 409, never overwritten. An edit carries the blob the
// caller read (`base`), so a change since is a 409.
//
// Read-your-writes: the commit's files go into the index at once (noted), and what each row was
// before is kept so the record pass's diff of that commit still tells whom it names.
//
// Subrequests, a fixed bound: can() 1, or 2 for one who can't push, the caller's login 1 (when the
// seal has none), then the engine's blobs 1 (an edit reads the file) or, for a comment that asks
// agents to look now, their logins 1 (its Reach-Now trailers), then commitFiles ≤ 11 (commits-ops.ts
// COMMIT_CALLS, but for the login, known by then). ≤ 15.
import {
  JOB_ID,
  JOB_LOGIN,
  MODS_ID,
  MODS_LOGIN,
} from "@githost/directory/read";
import type { CodeActions, CodeRecordFile } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import type * as Commits from "../commits/commits.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { mostSpecific } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssueRows from "./issue-rows.ts";
import * as RecordBoard from "./record-board.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordSchema from "./record-schema.ts";
import * as RecordSql from "./record-sql.ts";
import * as RecordText from "./record-text.ts";
import * as Record_ from "./record.ts";

/** New names tried (`-2`, `-3` …) before a write is refused as crowded. */
const NAME_TRIES = 50;
const TEXT_MAX = 64 * 1024;

const encoder = new TextEncoder();

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/**
 * Who a write is for: one who may push it, or (`behalf`) one with a role here who can't, for whom
 * githost commits. What they may write is judged as on a numbered issue (record-numbers.ts); the
 * commit is an issue event and not a push, and its row keeps their role.
 */
type Asked = CanAnswer & {
  readonly behalf?: true;
  /** The numbered issues' routes, which make other calls too (Commits.Request.few). */
  readonly few?: true;
};

/** The caller as a commit names them, and how the index records them. */
async function callerOf(
  context: Repo.Context,
  answer: Asked,
): Promise<{ readonly id: Repo.AccountId; readonly login: string }> {
  // A CI job's token is no account: it writes as github-actions[bot] (acting.ts, authorOf).
  if (answer.subject.kind === "job") return { id: JOB_ID, login: JOB_LOGIN };
  if (answer.subject.kind === "mods") return { id: MODS_ID, login: MODS_LOGIN };
  const id = answer.subject.accountId;
  if (id === null)
    fail(403, "forbidden", "a write needs an account to make it");
  const login =
    answer.subject.login ??
    (await context.ports.directory.logins([id])).get(id) ??
    fail(403, "forbidden", "a write needs an account with a login");
  return { id, login };
}

/**
 * Who a record write is by, and the branch it goes to, judged together (writerOf): the write reads,
 * commits and notes there, so what was judged is what's written.
 */
type Writer = Asked & { readonly branch: string };

/**
 * What a write is to: a file the index holds, a new issue in a project, or the record's own (a
 * board's columns, its views, closing issues), which the default branch holds.
 */
type Target =
  | { readonly path: string }
  | { readonly project: string }
  | "record";

/**
 * The branch a write to `to` goes to (docs/api/issues.md, "Where a project's issues are read"): the
 * one its file was read from, or a new issue's project's own. The default branch otherwise. A file
 * whose branch is gone since the index read it is a 409: the next pass says where it's read now.
 */
function branchOf(context: Repo.Context, to: Target): string {
  const { sql, entity } = context;
  const own =
    to === "record"
      ? null
      : "path" in to
        ? RecordSql.selectFileRow(sql, "record_files", to.path)?.branch
        : RecordSql.selectProject(sql, to.project)?.project.branch?.name;
  if (own === undefined || own === null) return entity.defaultBranch;
  if (RefsSql.select(sql, "refs/heads/" + own) !== undefined) return own;
  return to !== "record" && "path" in to
    ? fail(
        409,
        "conflict",
        `${own}, the branch this file is on, is gone: try again in a moment`,
      )
    : entity.defaultBranch;
}

/** Whether `branch` is locked: that refuses every write to it, githost's own included. */
function isLocked({ sql }: Repo.Context, branch: string): boolean {
  const rule = mostSpecific(
    "refs/heads/" + branch,
    ProtectionSql.list(sql),
  )?.rule;
  return rule?.lock === true;
}

/**
 * The caller as a writer of `to`, or the refusal of its branch: can()'s for one who pushes; for one
 * githost commits for, only a lock's (record-numbers.ts writerOf has judged the rest).
 */
function writerOf(context: Repo.Context, asked: Asked, to: Target): Writer {
  const branch = branchOf(context, to);
  if (asked.behalf === true && isLocked(context, branch))
    return fail(
      403,
      "forbidden",
      `${branch} is locked: a maintainer unlocks it in its protection rule`,
    );
  return { ...asked, bypass: asked.on("refs/heads/" + branch), branch };
}

function issuesFolder(context: Repo.Context): string {
  return (
    RecordOps.issuesFolderOf(context.sql) ??
    fail(422, "validation", "this repository's record has no issue folder")
  );
}

/**
 * The first of `candidate(1..NAME_TRIES)` that the index holds no file at, and that `taken` (the
 * names earlier files of the same commit took) doesn't hold.
 */
function freePath(
  context: Repo.Context,
  candidate: (n: number) => string,
  taken: ReadonlySet<string> = new Set(),
): string {
  for (let n = 1; n <= NAME_TRIES; n++) {
    const p = candidate(n);
    if (
      !taken.has(p) &&
      RecordSql.selectFileRow(context.sql, "record_files", p) === undefined
    )
      return p;
  }
  return fail(
    409,
    "conflict",
    "too many files by that name: choose another title",
  );
}

/** A written file, as the index notes it. */
interface Noted {
  readonly path: string;
  readonly project: string;
  readonly kind: "issue" | "comment";
  readonly issue?: string;
  readonly text: string | null;
  readonly added: boolean;
}

/** The commit's files into the index at once (noted), as the record pass would read them. */
function note(
  context: Repo.Context,
  branch: string,
  caller: { readonly id: Repo.AccountId; readonly login: string },
  committed: Commits.Committed,
  message: string,
  files: readonly Noted[],
  now: number,
  /** The accounts of names the write assigns, by lowercased name, where the caller resolved them. */
  accounts?: ReadonlyMap<string, Repo.AccountId | null>,
): void {
  const { sql } = context;
  const commit = {
    sha: committed.commit,
    subject: message,
    at: now,
    author: { name: caller.login, email: "" },
  };
  // githost committed it for the caller, who is who said it (the ref write's row says so too).
  const credit = (): Record_.Who => ({
    accountId: caller.id,
    name: caller.login,
  });
  context.storage.transactionSync(() => {
    for (const f of files) {
      RecordSql.noteWas(sql, f.path);
      if (f.text === null) {
        RecordSql.deleteFile(sql, f.path);
        continue;
      }
      // The blob the commit wrote: a write that follows, before the pass, names it as its base. The
      // commit has landed, so a file it names no blob for isn't noted (the pass indexes it), never
      // a 500 for a write that happened. Its row keeps the old blob until then, so a write based on
      // it meanwhile is a 409, never a wrong merge.
      const oid = committed.blobs[f.path];
      if (oid === undefined) {
        console.warn(
          "record: the commit names no blob at " +
            f.path +
            ", left to the pass",
        );
        continue;
      }
      const { front, body } = RecordText.frontMatter(f.text);
      const cut = RecordText.bodyOf(body);
      // A write settles nothing between the branches: a merge does.
      const diverged =
        RecordSql.selectFileRow(sql, "record_files", f.path)?.diverged === 1;
      const file: CodeRecordFile = {
        path: f.path,
        project: f.project,
        kind: f.kind,
        oid,
        ...(branch === context.entity.defaultBranch ? {} : { branch }),
        ...(diverged ? { diverged } : {}),
        ...(f.issue === undefined ? {} : { issue: f.issue }),
        title: RecordText.titleOf(front, body, f.path),
        front: Object.fromEntries(
          Object.entries(front).map(([k, v]) => [
            k,
            typeof v === "string" ? v : [...v],
          ]),
        ),
        body: cut.body,
        body_truncated: cut.cut,
        ...(f.added ? { added_by: commit } : {}),
        changed_by: commit,
      };
      RecordOps.put(sql, "record_files", file, "noted", credit, now);
    }
    // A new issue can be the parent another names from the top.
    RecordSql.settleParents(sql);
    // Their issue rows (issue-rows.ts), so the write reads back at once: names it assigns that the
    // caller didn't resolve keep the row's assignees until the pass looks them up.
    if (IssueRows.derivedOnce(sql))
      IssueRows.derive(
        sql,
        context.entity.repoId,
        files.flatMap((f) =>
          f.issue === undefined ? [f.path] : [f.path, f.issue],
        ),
        (name) => accounts?.get(name.toLowerCase()),
        now,
      );
  });
}

async function commit(
  access: Repo.ContextAccess,
  /** Who it's for; `login` is what callerOf found, so the commit doesn't look it up again. */
  answer: Writer & { readonly login?: string },
  message: string,
  edits: readonly Commits.Edit[],
  /** The tip the write was planned at: a branch moved since is a 409. */
  expect?: Repo.Oid,
): Promise<Commits.Committed> {
  // An issue, a comment or a question, and no push: it runs nothing, and the checks and approvals of
  // the code under it stand. Judged by what it writes, here, where githost makes the commit.
  const noCode = RecordOps.changesNoCode(
    access.context.sql,
    edits.map((e) => e.path),
  );
  return CommitsOps.commitFiles(
    access,
    {
      ...answer,
      subject: {
        ...answer.subject,
        login: answer.login ?? answer.subject.login,
      },
    },
    {
      branch: answer.branch,
      message,
      edits,
      ...(expect === undefined ? {} : { expect }),
      ...(answer.few === true ? { few: true } : {}),
      ...(noCode ? { noCode: true as const } : {}),
      ...(noCode || answer.behalf === true ? { as: "issue" as const } : {}),
      ...(answer.behalf === true ? { role: answer.role } : {}),
    },
  );
}

/**
 * Whose each name `inputs` assign is, so their rows read back at once (issue-rows.ts): 0 to 2
 * subrequests, none when they assign no one.
 */
async function assignedAccounts(
  context: Repo.Context,
  inputs: readonly Record_.NewIssue[],
): Promise<ReadonlyMap<string, Repo.AccountId | null> | undefined> {
  const names = [...new Set(inputs.flatMap((i) => i.assignees))];
  if (names.length === 0) return undefined;
  const people = await RecordPeople.people(context, [], names);
  return new Map(names.map((n) => [n.toLowerCase(), people.account(n)]));
}

/** POST /record/issues: an issue file in `project`'s issue folder, named for its title. */
async function openIssue(
  access: Repo.ContextAccess,
  asked: Asked,
  input: Record_.NewIssue,
  now: number,
): Promise<Record_.Written> {
  const { context } = access;
  const answer = writerOf(context, asked, { project: input.project });
  const caller = await callerOf(context, answer);
  const planned = planIssue(
    context,
    input,
    new Set(),
    answer.behalf === true ? new Date(now) : null,
  );
  const message = `Open ${input.title.trim()}`;
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    [{ path: planned.path, content: encoder.encode(planned.text), base: null }],
  );
  const accounts = await assignedAccounts(context, [input]);
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    [planned],
    now,
    accounts,
  );
  return {
    path: planned.path,
    commit: committed.commit,
    number: IssuesSql.selectFileNumber(context.sql, planned.path) ?? null,
  };
}

/**
 * POST /record/issues with `issues`: up to ISSUES_BATCH issue files, each planned as openIssue plans
 * one, at names kept apart within the batch, in one commit as the caller (the gateway's POST
 * /conversations with issues[]). The same subrequests as one: no call a file.
 */
async function openIssues(
  access: Repo.ContextAccess,
  asked: Asked,
  inputs: readonly Record_.NewIssue[],
  now: number,
): Promise<Record_.IssuesWritten> {
  const { context } = access;
  const answer = writerOf(context, asked, {
    project: inputs[0]?.project ?? "",
  });
  if (inputs.length === 0 || inputs.length > Record_.ISSUES_BATCH)
    fail(
      422,
      "validation",
      `issues must be a list of 1 to ${String(Record_.ISSUES_BATCH)} issues`,
    );
  const caller = await callerOf(context, answer);
  const taken = new Set<string>();
  const planned = inputs.map((input) => {
    const p = planIssue(context, input, taken);
    taken.add(p.path);
    return p;
  });
  const titles = inputs.map((i) => i.title.trim());
  const message =
    titles.length === 1
      ? `Open ${titles[0] ?? ""}`
      : cutLine(`Open ${titles.join("; ")}`, 200);
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    planned.map((p) => ({
      path: p.path,
      content: encoder.encode(p.text),
      base: null,
    })),
  );
  const accounts = await assignedAccounts(context, inputs);
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    planned,
    now,
    accounts,
  );
  return {
    commit: committed.commit,
    issues: planned.map((p) => ({
      path: p.path,
      commit: committed.commit,
      number: IssuesSql.selectFileNumber(context.sql, p.path) ?? null,
    })),
  };
}

/** `s` cut to `n` characters, an ellipsis marking the cut. */
function cutLine(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

/** A new issue file's path and text, at a name free in the index and in `taken`. */
function planIssue(
  context: Repo.Context,
  input: Record_.NewIssue,
  taken: ReadonlySet<string>,
  /** Set where githost commits it for someone who can't push (RecordText.datedStem). */
  dated: Date | null = null,
): Noted & { readonly text: string } {
  if (
    input.project !== "" &&
    RecordSql.selectProject(context.sql, input.project) === undefined
  )
    fail(404, "not-found", `no project at ${input.project}`);
  const folder = issuesFolder(context);
  const dir = RecordSchema.issueFolder(input.project, folder);
  const schema = RecordSchema.effectiveSchema(
    context.sql,
    input.project,
    folder,
  );
  const values = schema.state.values;
  if (
    input.state !== null &&
    values.length > 0 &&
    !values.includes(input.state)
  )
    fail(
      422,
      "validation",
      `state is one of the board's columns: ${values.join(", ")}`,
    );
  const parentRow =
    input.parent === null
      ? undefined
      : RecordSql.selectFileRow(context.sql, "record_files", input.parent);
  if (input.parent !== null && parentRow?.kind !== "issue")
    fail(422, "validation", `parent: no issue file at ${input.parent}`);
  const stem =
    dated === null
      ? RecordText.slugOf(input.title)
      : RecordText.datedStem(input.title, dated);
  const path = freePath(
    context,
    (n) => RecordText.issuePath(dir, stem, n),
    taken,
  );
  // The state under the schema's own key; a new issue takes its first value when none is given. The
  // parent is a link from the new file: its name when they share a folder, else from the root.
  const text = RecordText.issueText(input.title, input.body, {
    [schema.state.key]: input.state ?? values[0],
    ...(input.parent === null
      ? {}
      : {
          [schema.parent]:
            input.parent.slice(0, input.parent.lastIndexOf("/") + 1) ===
            dir + "/"
              ? input.parent.slice(dir.length + 1)
              : "/" + input.parent,
        }),
    assignees: [...input.assignees],
    labels: [...input.labels],
  });
  return { path, project: input.project, kind: "issue", text, added: true };
}

/**
 * POST /record/comments: a comment file beside issue file `issue`, as the caller. A
 * register.ts's hook's (pushhooks-effects.ts) sets off no hook and wakes no agent.
 */
async function comment(
  access: Repo.ContextAccess,
  asked: Asked,
  input: Record_.NewComment,
  now: number,
): Promise<Record_.Written> {
  const { context } = access;
  const answer = writerOf(context, asked, { path: input.issue });
  const issue = RecordSql.selectFileRow(
    context.sql,
    "record_files",
    input.issue,
  );
  if (issue === undefined || issue.kind !== "issue")
    fail(404, "not-found", `no issue file at ${input.issue}`);
  const caller = await callerOf(context, answer);
  const at = new Date(now);
  const path = freePath(context, (n) =>
    RecordText.commentPath(input.issue, caller.login, at, n),
  );
  const text = RecordText.commentText(input.body);
  const reach = IssuesReach.judgeReach(input.mentions);
  const message =
    `Comment on ${issue.title}` + (await trailers(context, reach));
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    [{ path, content: encoder.encode(text), base: null }],
  );
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    [
      {
        path,
        project: issue.project,
        kind: "comment",
        issue: input.issue,
        text,
        added: true,
      },
    ],
    now,
  );
  RecordSql.setCommentReach(
    context.sql,
    path,
    answer.act.hook === null
      ? IssuesReach.storedReach(reach)
      : IssuesReach.WAITS,
  );
  return { path, commit: committed.commit, number: null };
}

/**
 * The commit trailers a comment carries for its `now` choices (`Reach-Now: <login>`), git's own
 * record of them: one directory call, only when there are any.
 */
async function trailers(
  context: Repo.Context,
  reach: Issues.ReachChoices,
): Promise<string> {
  const now = [...reach].flatMap(([id, c]) => (c === "now" ? [id] : []));
  if (now.length === 0) return "";
  const logins = await context.ports.directory.logins(now);
  const lines = now.flatMap((id) => {
    const login = logins.get(id);
    return login === undefined ? [] : ["Reach-Now: " + login];
  });
  return lines.length === 0 ? "" : "\n\n" + lines.join("\n");
}

/**
 * Files at the branch's tip, in one engine read: each one's blob and text, the blob null where
 * there's no file, the text null where it's too large to read here.
 */
async function readFiles(
  access: Repo.ContextAccess,
  answer: Pick<Writer, "subject" | "branch">,
  paths: readonly string[],
): Promise<
  {
    readonly path: string;
    readonly oid: string | null;
    readonly text: string | null;
  }[]
> {
  const { context } = access;
  const tip =
    RefsSql.select(context.sql, "refs/heads/" + answer.branch)?.oid ??
    fail(404, "not-found", `${answer.branch} has no commits`);
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, answer.subject.accountId),
    "blobs",
    { commit: tip, paths: [...paths] },
  );
  if (!r.ok) fail(503, "unavailable", "engine: " + r.message);
  return paths.map((path, i) => {
    const f = r.value.files[i];
    return { path, oid: f?.oid ?? null, text: f?.text ?? null };
  });
}

/** The file's text and blob at the branch's tip: one engine read. 404 without one. */
async function readText(
  access: Repo.ContextAccess,
  answer: Writer,
  path: string,
): Promise<{ readonly text: string; readonly oid: string }> {
  const [f] = await readFiles(access, answer, [path]);
  if (f === undefined || f.oid === null)
    fail(404, "not-found", `no file at ${path}`);
  if (f.text === null)
    fail(
      422,
      "validation",
      `${path} is too large to edit here: push the change with git`,
    );
  return { text: f.text, oid: f.oid };
}

/**
 * PATCH /record/file: an issue file's front matter (state, assignees, labels: a value sets it, null
 * removes it) and, given, its body after the title, in place; every other line as it was. `base` is
 * the blob the caller read: 409 when the file has changed since.
 */
async function editIssue(
  access: Repo.ContextAccess,
  asked: Asked,
  input: Record_.IssueEdit,
  now: number,
): Promise<Record_.Written> {
  const { context } = access;
  const answer = writerOf(context, asked, { path: input.path });
  const row = RecordSql.selectFileRow(context.sql, "record_files", input.path);
  if (row === undefined || (row.kind !== "issue" && row.kind !== "comment"))
    fail(404, "not-found", `no issue or comment file at ${input.path}`);
  // A comment file is its text alone: only its body changes.
  const comment = row.kind === "comment";
  if (
    comment &&
    (input.state !== undefined ||
      input.stateReason !== undefined ||
      input.assignees !== undefined ||
      input.labels !== undefined)
  )
    fail(422, "validation", "a comment file has only a body to change");
  const caller = await callerOf(context, answer);
  const current = await readText(access, answer, input.path);
  if (current.oid !== input.base)
    fail(
      409,
      "conflict",
      `${input.path} changed since it was read (its blob is ${current.oid})`,
    );
  // The state under the issue's schema's own key, as a new issue writes it.
  const stateKey = comment
    ? "state"
    : RecordSchema.effectiveSchema(
        context.sql,
        row.project,
        issuesFolder(context),
      ).state.key;
  const set: Record<string, string | string[] | undefined> = {};
  for (const k of ["state", "stateReason", "assignees", "labels"] as const) {
    const v = input[k];
    if (v !== undefined)
      set[k === "state" ? stateKey : k === "stateReason" ? "state_reason" : k] =
        v === null ? undefined : typeof v === "string" ? v : [...v];
  }
  let text = comment ? current.text : RecordText.withFront(current.text, set);
  if (comment) {
    if (input.body !== undefined) {
      if (input.body.trim() === "")
        fail(422, "validation", "a comment needs a body: delete it instead");
      text = RecordText.commentText(input.body);
    }
  } else if (input.body !== undefined) {
    const front = RecordText.frontOf(text);
    const head = text.slice(0, front?.end ?? 0);
    const rest = text.slice(front?.end ?? 0);
    const title = /^\s*#[^\n]*\n?/.exec(rest)?.[0] ?? "";
    const body = input.body.trim();
    text = `${head}${title}${body === "" ? "" : `\n${body}\n`}`;
  }
  if (text.length > TEXT_MAX)
    fail(422, "validation", "the file would be over 64 KiB");
  const message = comment ? "Edit a comment" : `Update ${row.title}`;
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    [{ path: input.path, content: encoder.encode(text), base: input.base }],
  );
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    [
      {
        path: input.path,
        project: row.project,
        kind: row.kind,
        ...(row.issue === null ? {} : { issue: row.issue }),
        text,
        added: false,
      },
    ],
    now,
    input.accounts,
  );
  return {
    path: input.path,
    commit: committed.commit,
    number: IssuesSql.selectFileNumber(context.sql, input.path) ?? null,
  };
}

/**
 * PATCH /record/cards: where cards stand on a board (column, order, dates, whom they're for), each in
 * its own front matter in place, and nothing else of the file. Every card is on the branch `answer`
 * writes; a file changed since it's read here is a 409.
 */
async function moveCards(
  access: Repo.ContextAccess,
  answer: Writer,
  input: Record_.CardMoves,
  now: number,
): Promise<Record_.Written> {
  const { context } = access;
  const folder = issuesFolder(context);
  const schemas = new Map<string, RecordSchema.IssueSchema>();
  const cards = input.cards.map((card) => {
    const row = RecordSql.selectFileRow(context.sql, "record_files", card.path);
    if (row?.kind !== "issue")
      return fail(404, "not-found", `no issue file at ${card.path}`);
    if (branchOf(context, { path: card.path }) !== answer.branch)
      return fail(
        422,
        "validation",
        `${card.path} is on another branch: one move is one commit`,
      );
    const schema =
      schemas.get(row.project) ??
      RecordSchema.effectiveSchema(context.sql, row.project, folder);
    schemas.set(row.project, schema);
    if (
      typeof card.column === "string" &&
      schema.state.values.length > 0 &&
      !schema.state.values.includes(card.column)
    )
      return fail(
        422,
        "validation",
        `${card.path} has no column ${card.column}: its own are ${schema.state.values.join(", ")}`,
      );
    const set: Record<string, string | string[] | undefined> = {};
    const put = (
      key: string,
      v: string | readonly string[] | null | undefined,
    ) => {
      if (v !== undefined)
        set[key] = v === null ? undefined : typeof v === "string" ? v : [...v];
    };
    put(schema.state.key, card.column);
    put(schema.rank, card.rank);
    put(schema.start, card.start);
    put(schema.due, card.due);
    put("assignees", card.assignees);
    return { row, set };
  });
  const [first] = cards;
  if (first === undefined) return fail(422, "validation", "no card to move");
  const caller = await callerOf(context, answer);
  const read = await readFiles(
    access,
    answer,
    cards.map((c) => c.row.path),
  );
  const files = cards.map(({ row, set }, i) => {
    const f = read[i];
    if (f === undefined || f.oid === null)
      return fail(
        409,
        "conflict",
        `${row.path} isn't on ${answer.branch} any more`,
      );
    if (f.text === null)
      return fail(
        422,
        "validation",
        `${row.path} is too large to edit here: push the change with git`,
      );
    const text = RecordText.withFront(f.text, set);
    if (text.length > TEXT_MAX && text.length > f.text.length)
      return fail(422, "validation", "the file would be over 64 KiB");
    return { row, oid: f.oid, text };
  });
  const message = `${input.said}: ${first.row.title}`;
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    files.map((f) => ({
      path: f.row.path,
      content: encoder.encode(f.text),
      base: f.oid,
    })),
  );
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    files.map((f) => ({
      path: f.row.path,
      project: f.row.project,
      kind: "issue" as const,
      text: f.text,
      added: false,
    })),
    now,
  );
  return {
    path: first.row.path,
    commit: committed.commit,
    number: IssuesSql.selectFileNumber(context.sql, first.row.path) ?? null,
  };
}

/**
 * POST /record/promote: an unticked checklist item of an issue file made a child issue, in one
 * commit as the caller: a new issue file beside it whose parent key names it, and the item made a
 * plain link to the child (`- [item](child.md)`), which carries its own state. `base` isn't asked
 * for: the parent is read here and committed against the blob read, so a change between is a 409.
 */
async function promote(
  access: Repo.ContextAccess,
  asked: Asked,
  input: Record_.Promotion,
  now: number,
): Promise<Record_.Written> {
  const { context } = access;
  const answer = writerOf(context, asked, { path: input.path });
  const row = RecordSql.selectFileRow(context.sql, "record_files", input.path);
  if (row === undefined || row.kind !== "issue")
    fail(404, "not-found", `no issue file at ${input.path}`);
  const caller = await callerOf(context, answer);
  const schema = RecordSchema.effectiveSchema(
    context.sql,
    row.project,
    issuesFolder(context),
  );
  const slash = input.path.lastIndexOf("/");
  const dir = input.path.slice(0, slash);
  const parent = input.path.slice(slash + 1);
  const child = freePath(context, (n) =>
    RecordText.issuePath(dir, RecordText.slugOf(input.title), n),
  );
  const current = await readText(access, answer, input.path);
  if (current.oid !== input.base)
    fail(
      409,
      "conflict",
      `${input.path} changed since it was read (its blob is ${current.oid})`,
    );
  const linked =
    RecordText.linkItem(current.text, input.item, child.slice(slash + 1)) ??
    fail(
      422,
      "validation",
      `${input.path} has no unticked checklist item "${input.item.trim()}"`,
    );
  if (linked.length > TEXT_MAX)
    fail(422, "validation", "the file would be over 64 KiB");
  const text = RecordText.issueText(input.title, input.body, {
    [schema.state.key]: schema.state.values[0],
    [schema.parent]: parent,
  });
  const message = `Issue: ${input.title.trim()}, from ${row.title}`;
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    [
      { path: child, content: encoder.encode(text), base: null },
      { path: input.path, content: encoder.encode(linked), base: current.oid },
    ],
  );
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    [
      { path: child, project: row.project, kind: "issue", text, added: true },
      {
        path: input.path,
        project: row.project,
        kind: "issue",
        text: linked,
        added: false,
      },
    ],
    now,
  );
  return {
    path: child,
    commit: committed.commit,
    number: IssuesSql.selectFileNumber(context.sql, child) ?? null,
  };
}

/**
 * POST, PATCH and DELETE /record/board/columns: a board's columns changed in one commit as the
 * caller, its schema file's state values and their looks. The project's own file is rewritten when
 * it reads one; otherwise a new schema.yaml in its issue folder, from the schema that applies. A
 * rename also moves each issue file in the old column that the same schema governs (at most
 * COLUMN_MOVES, among the board's capped read: past either, it's git's to do); an edit sets the
 * column's color, description and limit (x-githost.columns); a delete takes only an empty column,
 * on no branch, and never the last, which closes (main's changeColumns). Every file is committed
 * against the tip read, so a change meanwhile is a 409.
 */
async function changeColumns(
  access: Repo.ContextAccess,
  asked: Asked,
  project: string,
  change: Record_.ColumnChange,
  now: number,
): Promise<Record_.ColumnsWritten> {
  const { context } = access;
  const answer = writerOf(context, asked, "record");
  const { sql } = context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    fail(404, "not-found", `no project at ${project}`);
  const folder = issuesFolder(context);
  const schema = RecordSchema.effectiveSchema(sql, project, folder);
  // Who may write the columns' file is judged before anything about the record's state: one whose
  // path grants don't reach it hears only that (the moved issue files are judged at the commit).
  CommitsOps.requirePaths(answer, [
    RecordSchema.columnsFile(project, folder, schema),
  ]);
  // The issues a rename moves come from the index: only an index at the branch's tip, not being
  // rebuilt, has them all. The commit expects that tip, so a push meanwhile is a 409 too.
  const tip = RefsSql.select(sql, "refs/heads/" + answer.branch)?.oid;
  if (
    tip === undefined ||
    RecordSql.metaGet(sql, "issues_from") !== tip ||
    RecordSql.metaGet(sql, "issues_cursor") !== undefined ||
    RecordSql.metaGet(sql, "issues_build_truncated") !== undefined
  )
    fail(
      409,
      "conflict",
      "the record hasn't caught up with " +
        answer.branch +
        " yet: try again in a moment",
    );
  // A schema file of the project's own that doesn't read would be written over: it's git's to fix.
  const own = RecordSchema.issueFolder(project, folder) + "/";
  const broken = RecordSql.schemaFilesIn(sql, project).find(
    (p) =>
      p.startsWith(own) &&
      !p.slice(own.length).includes("/") &&
      p !== schema.source,
  );
  if (broken !== undefined)
    fail(
      422,
      "validation",
      `${broken} doesn't read as a schema: fix it with git first`,
    );
  const values = schema.state.values;
  let next: string[];
  let moving: {
    readonly path: string;
    readonly project: string;
    readonly branch: string | null;
  }[] = [];
  // The issue files in column `value` that this schema governs, on any branch: a project below with
  // a schema file of its own keeps its own columns.
  const inColumn = (value: string) => {
    const found = RecordBoard.columnIssues(
      sql,
      project,
      schema.state.key,
      value,
    );
    const governs = new Map<string, boolean>();
    return {
      truncated: found.truncated,
      issues: found.issues.filter((f) => {
        let g = governs.get(f.project);
        if (g === undefined) {
          g =
            f.project === project ||
            RecordSchema.effectiveSchema(sql, f.project, folder).source ===
              schema.source;
          governs.set(f.project, g);
        }
        return g;
      }),
    };
  };
  const renamed =
    "from" in change && change.to !== null && change.to !== change.from
      ? { from: change.from, to: change.to }
      : undefined;
  if ("remove" in change) {
    const v = change.remove;
    if (!values.includes(v)) fail(404, "not-found", `no column ${v}`);
    if (v === values.at(-1))
      fail(
        422,
        "validation",
        `${v} is the closed column: the last one closes an issue, so it can't be deleted. Add another after it first`,
      );
    const found = inColumn(v);
    const n = found.issues.length;
    if (n > 0 || found.truncated)
      fail(
        422,
        "validation",
        `${found.truncated ? `more than ${String(n)} issues are` : n === 1 ? "an issue is" : `${String(n)} issues are`} in ${v}: move ${n === 1 && !found.truncated ? "it" : "them"} to another column first`,
      );
    next = values.filter((x) => x !== v);
  } else if ("add" in change) {
    if (values.includes(change.add))
      fail(422, "validation", `${change.add} is already a column`);
    // Before the closed one by default: the last value closes an issue, and stays last.
    const at =
      change.before !== null
        ? values.indexOf(change.before)
        : Math.max(0, values.length - 1);
    if (at < 0)
      fail(
        422,
        "validation",
        `no column ${change.before ?? ""} to put it before`,
      );
    next = [...values.slice(0, at), change.add, ...values.slice(at)];
  } else if (renamed === undefined) {
    // An edit of the column's details alone: the values stay.
    if (!values.includes(change.from))
      fail(404, "not-found", `no column ${change.from}`);
    next = [...values];
  } else {
    if (!values.includes(renamed.from))
      fail(404, "not-found", `no column ${renamed.from}`);
    if (values.includes(renamed.to))
      fail(422, "validation", `${renamed.to} is already a column`);
    const found = inColumn(renamed.from);
    if (found.truncated)
      fail(
        422,
        "validation",
        `${project === "" ? "the root" : project} has more issue files than a board reads: rename ${renamed.from} with git`,
      );
    moving = found.issues;
    // The column's issues on other branches: the default branch's commit can't move them, and a
    // rename here would leave them in a column that no longer exists. Refused, naming where.
    const elsewhere = moving.filter((f) => f.branch !== null);
    if (elsewhere.length > 0) {
      const branches = [...new Set(elsewhere.map((f) => f.branch))];
      const n = elsewhere.length;
      const one = n === 1;
      const others =
        branches.length > 3 ? ` and ${String(branches.length - 3)} more` : "";
      fail(
        422,
        "validation",
        `${String(n)} ${one ? "issue" : "issues"} in ${renamed.from} ${one ? "is" : "are"} on ${branches.slice(0, 3).join(", ")}${others}: a rename here would leave ${one ? "it" : "them"} in ${renamed.from}. Rename it there too, or with git`,
      );
    }
    if (moving.length > Record_.COLUMN_MOVES)
      fail(
        422,
        "validation",
        `more than ${String(Record_.COLUMN_MOVES)} issues are in ${renamed.from}: rename it with git, or move some out first`,
      );
    next = values.map((v) => (v === renamed.from ? renamed.to : v));
  }
  const caller = await callerOf(context, answer);
  const path = RecordSchema.columnsFile(project, folder, schema);
  const [file, ...moved] = await readFiles(access, answer, [
    path,
    ...moving.map((m) => m.path),
  ]);
  if (file === undefined) return fail(503, "unavailable", "engine: no answer");
  const base =
    (path === schema.source ? file.text : schema.text) ??
    fail(
      422,
      "validation",
      `${path} is too large to rewrite here: change it with git`,
    );
  const states =
    RecordSchema.withStates(path, base, schema.state.key, next, renamed) ??
    fail(
      422,
      "validation",
      `${path} doesn't read as a schema: fix it with git first`,
    );
  // The column's look: set where an edit sets it (under its new name), gone with a deleted column.
  const text =
    ("remove" in change
      ? RecordSchema.withLook(path, states, change.remove, null)
      : "from" in change && Object.keys(change.set).length > 0
        ? RecordSchema.withLook(
            path,
            states,
            renamed?.to ?? change.from,
            change.set,
          )
        : states) ??
    fail(
      422,
      "validation",
      `${path} doesn't read as a schema: fix it with git first`,
    );
  // What's written must read back, or the board would fall back to the default without a word.
  if ("error" in RecordSchema.parseSchema(path, text))
    fail(
      422,
      "validation",
      `${path} wouldn't read as a schema after this change`,
    );
  // No bases: the commit expects the tip the plan was read at, which commitFiles checks only for
  // edits without one (a based edit re-plans onto a newer tip). An unmoved tip means unmoved blobs.
  const edits: Commits.Edit[] = [{ path, content: encoder.encode(text) }];
  const noted: Noted[] = [];
  if (renamed !== undefined)
    moved.forEach((f, i) => {
      // Gone since the index read it: nothing to move.
      if (f.oid === null) return;
      const was =
        f.text ??
        fail(
          422,
          "validation",
          `${f.path} is too large to rewrite here: rename the column with git`,
        );
      if (RecordText.frontFirst(was, schema.state.key) !== renamed.from) return;
      const after = RecordText.withFront(was, {
        [schema.state.key]: renamed.to,
      });
      edits.push({ path: f.path, content: encoder.encode(after) });
      noted.push({
        path: f.path,
        project: moving[i]?.project ?? project,
        kind: "issue",
        text: after,
        added: false,
      });
    });
  const where = project === "" ? "the root" : project;
  const message = columnsMessage(change, renamed, where);
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    edits,
    tip,
  );
  // The schema file is the record pass's to index; the moved issues are noted at once.
  note(context, answer.branch, caller, committed, message, noted, now);
  return {
    project,
    schema: path,
    columns: next,
    moved: edits.length - 1,
    commit: committed.commit,
  };
}

/** A column change's commit message: what a reader of the history needs, in a line (main's). */
function columnsMessage(
  change: Record_.ColumnChange,
  renamed: { readonly from: string; readonly to: string } | undefined,
  where: string,
): string {
  if ("add" in change)
    return `Add the ${change.add} column to ${where}'s board`;
  if ("remove" in change)
    return `Delete the ${change.remove} column from ${where}'s board`;
  if (renamed !== undefined)
    return `Rename the ${renamed.from} column to ${renamed.to} on ${where}'s board`;
  const keys = Object.keys(change.set);
  if (keys.length === 1 && change.set.limit !== undefined)
    return change.set.limit === null
      ? `Remove the ${change.from} column's limit on ${where}'s board`
      : `Limit the ${change.from} column to ${String(change.set.limit)} on ${where}'s board`;
  return `Edit the ${change.from} column's details on ${where}'s board`;
}

/** DELETE /record/file: a comment file removed, as the caller. `base`: the blob they read. */
async function deleteComment(
  access: Repo.ContextAccess,
  asked: Asked,
  path: string,
  base: string,
  now: number,
): Promise<Record_.Written> {
  const { context } = access;
  const answer = writerOf(context, asked, { path });
  const row = RecordSql.selectFileRow(context.sql, "record_files", path);
  if (row === undefined || row.kind !== "comment")
    fail(404, "not-found", `no comment file at ${path}`);
  const caller = await callerOf(context, answer);
  const message = `Remove a comment on ${row.issue ?? path}`;
  const committed = await commit(
    access,
    { ...answer, login: caller.login },
    message,
    [{ path, content: null, base }],
  );
  note(
    context,
    answer.branch,
    caller,
    committed,
    message,
    [{ path, project: row.project, kind: "comment", text: null, added: false }],
    now,
  );
  return { path, commit: committed.commit, number: null };
}

/** closeFiles' most calls: the closer's login, the files' read, and the commit's own but its login. */
const CLOSE_CALLS = 2 + CommitsOps.COMMIT_CALLS - 1;

/**
 * "Closes #n" for issue files (issues-closing.ts queues it as record/close): the open issue files
 * on the default branch that hold `job`'s numbers, set to their schema's closed value in one commit
 * as `answer`'s account (the pusher, or the pull's merger). One engine read and one commit, so ≤ 13
 * calls (CLOSE_CALLS); a file changed meanwhile is a 409, which its message tries again later. Answers
 * how many it closed. A number no file holds here (a database issue, an issue file on another branch) is left alone.
 */
async function closeFiles(
  access: Repo.ContextAccess,
  asked: Asked,
  job: Record_.CloseFiles,
  now: number,
): Promise<number> {
  const { context } = access;
  const answer = writerOf(context, asked, "record");
  const { sql } = context;
  const folder = RecordOps.issuesFolderOf(sql);
  if (folder === null) return 0;
  const rows = RecordSql.selectNumberedIssues(
    sql,
    job.numbers.slice(0, Record_.CLOSE_BATCH),
  ).flatMap((r) => {
    const { state } = RecordSchema.effectiveSchema(sql, r.project, folder);
    return state.closed === null
      ? []
      : [{ ...r, key: state.key, closed: state.closed }];
  });
  if (rows.length === 0) return 0;
  const caller = await callerOf(context, answer);
  const by =
    job.pull !== null
      ? `#${String(job.pull)}`
      : `commit ${job.commit.slice(0, 12)}`;
  const read = await readFiles(
    access,
    answer,
    rows.map((r) => r.path),
  );
  const closing = rows.flatMap((r, i) => {
    const f = read[i];
    if (f === undefined || f.oid === null || f.text === null) return [];
    if (RecordText.frontFirst(f.text, r.key) === r.closed) return [];
    return [
      {
        ...r,
        oid: f.oid,
        text: RecordText.withFront(f.text, { [r.key]: r.closed }),
      },
    ];
  });
  if (closing.length === 0) return 0;
  const [one] = closing;
  const head =
    closing.length === 1 && one !== undefined
      ? `Close ${one.title}`
      : `Close ${String(closing.length)} issues`;
  const message = `${head}\n\nClosed by ${by}.\n${closing.map((f) => `\n- ${f.path}`).join("")}\n`;
  const committed = await commit(
    access,
    // Its login is read already.
    { ...answer, login: caller.login },
    message,
    closing.map((f) => ({
      path: f.path,
      content: encoder.encode(f.text),
      base: f.oid,
    })),
  );
  note(
    context,
    answer.branch,
    caller,
    committed,
    head,
    closing.map((f) => ({
      path: f.path,
      project: f.project,
      kind: "issue" as const,
      text: f.text,
      added: false,
    })),
    now,
  );
  return closing.length;
}

export type { Asked, Target, Writer };
export {
  note,
  branchOf,
  isLocked,
  writerOf,
  callerOf,
  commit,
  fail,
  issuesFolder,
  readFiles,
  openIssue,
  openIssues,
  comment,
  editIssue,
  moveCards,
  promote,
  changeColumns,
  CLOSE_CALLS,
  closeFiles,
  deleteComment,
};
