// POST /issues/import {path}: an issue file made a numbered issue, as piece 5 of ISSUES-DB.md moves a
// repository's issues into the database. The importer names the file and nothing else. The Repo
// reads the rest from its own record and the engine, so an import claims nothing githost hasn't
// already seen (rev-auth's rules, 2026-12-16):
//
// - The issue keeps the number the file holds (a new one only for a file that holds none), and its
//   title, state, labels, parent and assignees are the file's front matter as the record holds it now.
// - Its body is the file's text as the commit that added it wrote it. Text others added later comes
//   in a later step, by commit, as their own comments.
// - Each comment file becomes a comment, at the time the commit that added it was made.
// - Each change the record's history keeps to the state, labels or assignees becomes that event.
// - Each part is credited by the commit it came from. A real account is credited only when the
//   commit's verified pusher (provenance) is the account its author email names, which a history
//   push of others' commits never is. Otherwise the part is ghost's (account 0), and the identity
//   the commit names is kept beside it. Every part's commit, identity and credit are in
//   issue_import_credits, and the issue's import in issue_imports.
// - Nothing is announced: no subscription, notification, webhook or feed entry. An assignee is
//   history, as the file named them, and nobody is asked to act.
//
// A file the record reads from a project's own branch is imported from there, from the tip pinned
// when the issue is made. A later merge of that branch into main keeps the issue one, under its
// number (tested). That such a merge isn't announced as a new issue file is not tested: if one ever
// is, the fix is in the record's events path, not here.
//
// Idempotent by number: importing a file already imported answers the issue and writes nothing.
// Only a repository admin may import. Bounds: can() 1, then for a file not yet imported its history
// (1 engine read) and its comment folder's (1, when it has comments), its text when it was added
// (1), and the people its front matter names (≤ 2): 6 subrequests. A file whose history and
// comments together pass MAX_IMPORT_COMMITS commits is refused (413), never cut short.
import * as Acts from "../acts/acts.ts";
import type { CodeActions, CodeEngineCommit } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as AuditSql from "@githost/lib/audit-sql";
import { parse as parseYaml } from "yaml";
import * as AuditActs from "../audit/audit-acts.ts";
import { codeGrant } from "../code/code-ops.ts";
import { noreplyHost } from "../merge/merge-path.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as RecordPeople from "../record/record-people.ts";
import * as RecordSql from "../record/record-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as DirectoryPort from "../repo/directory-port.ts";
import { recorded } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesImportSql from "./issues-import-sql.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";
import type * as Issues from "./issues.ts";

/** The most commits one import reads for a file and its comments; past it, 413. */
const MAX_IMPORT_COMMITS = 100;
/** The most comment files one import takes; past it, 413. */
const MAX_IMPORT_COMMENTS = 100;

/** Who a ghost part is: no account. */
const GHOST: Repo.Actor = { accountId: 0, ownerId: null };

/** githost's noreply address with its account id: `<id>+<login>@noreply.<host>`. */
const NOREPLY_ID = /^(\d+)\+[^@\s]+@(?:users\.)?noreply\.[^@\s]+$/i;

/** A noreply address as a mapping key, lowercased: its account id, its login and its host. */
const NOREPLY_KEY = /^(\d+)\+([^@\s]+)@noreply\.([^@\s]+)$/;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/** A commit's credit: an account, and how. */
interface Credited {
  readonly actor: Repo.Actor;
  readonly credit: IssuesImportSql.Credit;
  readonly source: string;
  readonly sha: string | null;
  readonly at: number | null;
  /** For `mapped`: the commit of the identity mapping that named the account. */
  readonly mappedIn: string | null;
}

/** Where the repository's owner maps identities from before githost to its agents (resolver step 2). */
const MAPPING_PATH = ".githost/imported-identities.yml";

/**
 * The owner's identity mapping, as verified: the commit that last changed it, the person who owns the
 * repository's owner that committed and pushed it, and each identity's email (lowercased) to the
 * owner's agent it names.
 */
interface Mapping {
  readonly sha: string;
  readonly by: Repo.AccountId;
  /**
   * When githost recorded the mapping's own push: it maps only commits pushed here at or before then,
   * since an email is anyone's to write in a commit made after it.
   */
  readonly cutoff: number;
  readonly to: ReadonlyMap<string, Repo.Actor>;
}

/** What the engine said of the file: the commits that touched it and its comments, and its first text. */
interface Read {
  readonly commits: ReadonlyMap<string, CodeEngineCommit>;
  /** The commit that added the file at this path: its history's oldest. */
  readonly opening: CodeEngineCommit;
  readonly text: string;
}

/**
 * Credit each commit: a real account only where its verified pusher is the account its author email
 * names by id. One read of commit_pushes for them all.
 */
function creditor(
  sql: Repo.Context["sql"],
  commits: ReadonlyMap<string, CodeEngineCommit>,
  mapping: Mapping | undefined,
  placeholders: Placeholders,
): (sha: string | null, fallback: string) => Credited {
  const pushes = ProvenanceSql.selectCommitPushes(sql, [...commits.keys()]);
  return (sha, fallback) => {
    const c = sha === null ? undefined : commits.get(sha);
    if (c === undefined)
      return {
        actor: GHOST,
        credit: "ghost",
        source: fallback,
        sha,
        at: null,
        mappedIn: null,
      };
    const source = c.author.name + " <" + c.author.email + ">";
    const id = NOREPLY_ID.exec(c.author.email.trim())?.[1];
    const push = pushes.get(c.oid);
    if (
      id !== undefined &&
      push !== undefined &&
      push.agentId !== null &&
      push.agentId === Number(id)
    )
      return {
        actor: { accountId: push.agentId, ownerId: push.ownerId },
        credit: "push",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: null,
      };
    // Step 2: the owner's mapping names the identity's email, for a commit githost recorded pushed by
    // the mapping's own push (rev-auth): one written later under the same email is anyone's, and
    // one with no push recorded is nobody's.
    const mapped =
      mapping === undefined || push === undefined || push.at > mapping.cutoff
        ? undefined
        : mapping.to.get(c.author.email.trim().toLowerCase());
    if (mapping !== undefined && mapped !== undefined)
      return {
        actor: mapped,
        credit: "mapped",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: mapping.sha,
      };
    // Step 3: the owner's imported identity (a placeholder agent) of the commit's bare agent name,
    // for a commit githost recorded pushed before the import began, by the owner itself or one of its
    // own agents (projects-ux, by id from the push row: no read): one written under the name since is
    // anyone's, and one an outsider with write access pushed doesn't borrow a legacy name.
    const name = AGENT_NAME.exec(c.author.email.trim().toLowerCase())?.[1];
    const ownPush =
      push !== undefined &&
      (push.agentId === placeholders.ownerId ||
        push.ownerId === placeholders.ownerId);
    const placeholder =
      name === undefined ||
      push === undefined ||
      !ownPush ||
      push.at >= placeholders.before
        ? undefined
        : placeholders.to.get(name);
    if (placeholder !== undefined)
      return {
        actor: { accountId: placeholder, ownerId: placeholders.ownerId },
        credit: "placeholder",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: null,
      };
    return {
      actor: GHOST,
      credit: "ghost",
      source,
      sha: c.oid,
      at: c.author.at,
      mappedIn: null,
    };
  };
}

/** A legacy agent's address, `<name>@agents.invalid`: its bare name. */
const AGENT_NAME = /^([a-z0-9][a-z0-9-]{0,38})@agents\.invalid$/;

/** The owner's imported identities the commits name, and the push time a commit must precede. */
interface Placeholders {
  readonly ownerId: Repo.AccountId;
  readonly to: ReadonlyMap<string, Repo.AccountId>;
  readonly before: number;
}

/**
 * The owner's placeholder agents for the bare agent names the commits' authors carry (resolver step
 * 3): one directory read, none when no commit names one. Only placeholders, never a real agent of
 * the name (DirectoryPort.placeholders). Past MAX_OWNER_NAMES names, 413: never some named and the
 * rest left to ghost.
 */
async function placeholdersOf(
  context: Repo.Context,
  commits: Iterable<CodeEngineCommit>,
  before: number,
): Promise<Placeholders> {
  const { ownerId } = context.entity;
  const names = [
    ...new Set(
      [...commits].flatMap((c) => {
        const n = AGENT_NAME.exec(c.author.email.trim().toLowerCase())?.[1];
        return n === undefined ? [] : [n];
      }),
    ),
  ];
  if (names.length > DirectoryPort.MAX_OWNER_NAMES)
    fail(
      413,
      "too-large",
      "more than " +
        String(DirectoryPort.MAX_OWNER_NAMES) +
        " identities from before githost",
    );
  const to =
    names.length === 0
      ? new Map<string, Repo.AccountId>()
      : await context.ports.directory.placeholders(ownerId, names);
  return { ownerId, to, before };
}

/**
 * The tip of `branch` (a short name, as the record names a project's own branch), or of the default
 * branch for null. The branch is only ever the record's for the path, never the caller's.
 */
function tipOf(context: Repo.Context, branch: string | null): string {
  const { sql, entity } = context;
  const ref =
    branch === null
      ? RefsSql.selectHead(sql, entity.defaultBranch)
      : "refs/heads/" + branch;
  const tip = ref === undefined ? undefined : RefsSql.select(sql, ref)?.oid;
  if (tip === undefined)
    return fail(
      404,
      "not-found",
      branch === null
        ? "the repository has no default branch"
        : "no branch " + branch,
    );
  return tip;
}

/**
 * The owner's identity mapping at the default branch's tip, verified, or none when there's no file
 * (resolver step 2: rev-auth, 2026-12-16). Its last commit must be a person's own, by its verified
 * pusher whose noreply id its author email names, and that person must be the repository's owner or
 * an owner of the organization that is, as it stands. A file that fails that, or names what isn't the
 * owner's agent, refuses the import (409): an import is final, so a mapping is never half taken. The
 * history 1, the text 1, ownership 1, the names 1: 4 subrequests, none without a file.
 */
async function mappingOf(
  access: Repo.ContextAccess,
  tip: string,
): Promise<Mapping | undefined> {
  const { context } = access;
  const { sql, entity, ports } = context;
  const r = await ports.engine.code<{
    commits: CodeEngineCommit[];
    next: string | null;
  }>(await codeGrant(context, null), "history", {
    start: [tip],
    path: MAPPING_PATH,
    limit: 1,
  });
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  const last = r.value.commits[0];
  if (last === undefined) return undefined;
  const refuse = (why: string): never =>
    fail(409, "conflict", MAPPING_PATH + " at " + last.oid + " " + why);
  const push = ProvenanceSql.selectCommitPushes(sql, [last.oid]).get(last.oid);
  const id = NOREPLY_ID.exec(last.author.email.trim())?.[1];
  if (
    push === undefined ||
    push.agentId === null ||
    push.ownerId !== null ||
    id === undefined ||
    push.agentId !== Number(id)
  )
    return refuse("isn't a person's own commit, pushed by them");
  const by = push.agentId;
  if (by !== entity.ownerId && !(await ports.tenant.owns(entity.ownerId, by)))
    return refuse("was committed by someone who doesn't own this repository");
  const b = await ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, null),
    "blobs",
    { commit: last.oid, paths: [MAPPING_PATH] },
  );
  if (!b.ok) return fail(503, "unavailable", "engine: " + b.message);
  const text = b.value.files[0]?.text;
  if (text === undefined || text === null) return undefined;
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return refuse("isn't YAML");
  }
  const identities =
    typeof doc === "object" && doc !== null && "identities" in doc
      ? doc.identities
      : undefined;
  if (typeof identities !== "object" || identities === null)
    return refuse("has no `identities:` map");
  const pairs = Object.entries(identities).map(
    ([email, name]: [string, unknown]) =>
      typeof name === "string"
        ? ([email.trim().toLowerCase(), name.trim().toLowerCase()] as const)
        : refuse("maps " + email + " to something that isn't a name"),
  );
  if (pairs.length > DirectoryPort.MAX_OWNER_NAMES)
    fail(
      413,
      "too-large",
      MAPPING_PATH +
        " maps more than " +
        String(DirectoryPort.MAX_OWNER_NAMES) +
        " identities",
    );
  // Live and retired agents alike (codeOwners reads retired ones too): a retired agent is still
  // credited for its own words (product-head, rev-auth), and its login is never anyone else's.
  const found = await ports.directory.codeOwners(
    entity.ownerId,
    pairs.map(([, name]) => name),
  );
  const owner = found.owner?.login.toLowerCase();
  const host = noreplyHost(context.env.PUBLIC_ORIGIN);
  const to = new Map<string, Repo.Actor>();
  for (const [email, name] of pairs) {
    const account = found.ids.get(name);
    if (
      owner === undefined ||
      !name.startsWith(owner + "/") ||
      account === undefined
    )
      return refuse(
        "maps " + email + " to " + name + ", which isn't this owner's agent",
      );
    // A githost noreply address names its account by construction: the mapping may say it's that
    // account only, by id and by login (`owner.name` for an agent), never another's (rev-auth). It's
    // how an owner speaks for its agents' own commits that someone else pushed, as a history push is.
    // Only this deployment's own: another host's noreply (GitHub's) is an ordinary email to map.
    const noreply = NOREPLY_KEY.exec(email);
    if (
      noreply !== null &&
      noreply[3] === host &&
      (Number(noreply[1]) !== account || noreply[2] !== name.replace("/", "."))
    )
      return refuse(
        "maps " +
          email +
          " to " +
          name +
          ", which isn't the account that address names",
      );
    to.set(email, { accountId: account, ownerId: entity.ownerId });
  }
  return { sha: last.oid, by, cutoff: push.at, to };
}

/**
 * The commit that added a comment file, among those the engine walked for its folder, and who the
 * record says wrote it. The record's own commit when the walk has it; otherwise (a history push gave
 * the commit a new sha the record hasn't caught up with) the one walked commit by the same author name
 * at the same time, or none. Only the commit found is credited, by its own author and push: the
 * record's signer is never a credit, only the identity a ghost part keeps, as `name`.
 */
function commentCommit(
  commits: ReadonlyMap<string, CodeEngineCommit>,
  c: RecordSql.ListedRow,
): [string | null, string] {
  const who = whoOf(c.added_by);
  return [found(commits, c.added_sha, who, c.added_at), who];
}

/** `sha` when the walk has it, else the one walked commit by `name` at `at`, else none. */
function found(
  commits: ReadonlyMap<string, CodeEngineCommit>,
  sha: string | null,
  name: string,
  at: number | null,
): string | null {
  if (sha !== null && commits.has(sha)) return sha;
  const same =
    at === null || name === ""
      ? []
      : [...commits.values()].filter(
          (k) => k.author.at === at && k.author.name === name,
        );
  return same.length === 1 ? (same[0]?.oid ?? null) : null;
}

/**
 * The git name of the record's signer, or "" for none: what its commit's author line says, which the
 * row keeps as `claimed` where the pusher is someone else (record.ts RecordWho).
 */
function whoOf(stored: string | null): string {
  if (stored === null) return "";
  let v: unknown;
  try {
    v = JSON.parse(stored);
  } catch {
    return stored;
  }
  if (typeof v !== "object" || v === null) return "";
  const claimed: unknown = Reflect.get(v, "claimed");
  const name: unknown = Reflect.get(
    typeof claimed === "object" && claimed !== null ? claimed : v,
    "name",
  );
  return typeof name === "string" ? name : "";
}

/** The engine's history of `path` from the default branch's tip, oldest last. */
async function historyOf(
  context: Repo.Context,
  tip: string,
  path: string,
): Promise<CodeEngineCommit[]> {
  const r = await context.ports.engine.code<{
    commits: CodeEngineCommit[];
    next: string | null;
  }>(await codeGrant(context, null), "history", {
    start: [tip],
    path,
    limit: MAX_IMPORT_COMMITS + 1,
  });
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  // A walk the engine stopped short of the file's first commit (its scan's cap) would misread who
  // opened it: refused, never guessed.
  if (r.value.next !== null && r.value.commits.length <= MAX_IMPORT_COMMITS)
    fail(
      503,
      "unavailable",
      "the engine didn't reach the start of " + path + "'s history in one read",
    );
  return r.value.commits;
}

/** A file's text without its front matter and, when the title is its heading, that heading. */
function bodyOf(text: string, title: string): string {
  const rest = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const heading = /^\s*#\s+(.+?)\s*$/m.exec(rest);
  return (
    heading !== null && heading[1] === title
      ? rest.slice(0, heading.index) +
        rest.slice(heading.index + heading[0].length)
      : rest
  ).trim();
}

/** The engine's part: the file's and its comments' commits, and the file's text when it was added. */
async function readFile(
  context: Repo.Context,
  path: string,
  title: string,
  comments: number,
  tip: string,
): Promise<Read> {
  const own = await historyOf(context, tip, path);
  const folder =
    comments === 0
      ? []
      : await historyOf(context, tip, path.replace(/\.md$/, ""));
  const commits = new Map<string, CodeEngineCommit>();
  for (const c of [...own, ...folder]) commits.set(c.oid, c);
  if (own.length > MAX_IMPORT_COMMITS || commits.size > MAX_IMPORT_COMMITS)
    fail(
      413,
      "too-large",
      path +
        " and its comments have more than " +
        String(MAX_IMPORT_COMMITS) +
        " commits; it can't be imported in one call",
    );
  const opening =
    own.at(-1) ??
    fail(404, "not-found", "no commit on the default branch adds " + path);
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, null),
    "blobs",
    { commit: opening.oid, paths: [path] },
  );
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  const text = r.value.files[0]?.text;
  if (text === undefined || text === null)
    return fail(422, "unreadable", path + " wasn't text when it was added");
  return { commits, opening, text: bodyOf(text, title) };
}

const list = (v: string | readonly string[] | null | undefined): string[] =>
  v === null || v === undefined
    ? []
    : (typeof v === "string" ? v.split(",") : [...v])
        .map((x) => x.trim())
        .filter((x) => x !== "");

/**
 * Import the issue file at `path` (a repository admin), or answer the issue it already became.
 * Up to 5 subrequests after can(): see the header.
 */
async function importIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  path: string,
  now: number,
): Promise<Imported> {
  if (!IssuesOps.atLeast(acting, "admin"))
    fail(403, "forbidden", "importing issues needs admin access");
  const { context } = access;
  const { sql } = context;
  // Imported already: walk its next commit, or answer it as it is when the walk is done.
  const walk = IssuesImportSql.selectWalk(sql, path);
  if (walk !== undefined) {
    const outcome = walk.done
      ? await again(access, path, walk, now)
      : await step(access, path, walk, now);
    return { issue: IssuesOps.mustIssue(access, walk.number), outcome };
  }
  const row = RecordSql.selectListed(sql, path);
  // The record's own reading of the path: the default branch, or the project's own branch it reads
  // that project's issues from (`branch: project/{name}`). Nobody else picks the branch.
  if (row === undefined || row.kind !== "issue")
    return fail(404, "not-found", path + " is no issue file the record reads");
  const comments = RecordSql.selectComments(sql, path, MAX_IMPORT_COMMENTS + 1);
  if (comments.length > MAX_IMPORT_COMMENTS)
    fail(
      413,
      "too-large",
      path + " has more than " + String(MAX_IMPORT_COMMENTS) + " comments",
    );
  // Pinned: every later step walks from this commit, never from the branch's tip as it moves.
  const pinned = tipOf(context, row.branch);
  const read = await readFile(
    context,
    path,
    row.title,
    comments.length,
    pinned,
  );
  const mapping = await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(
    context,
    read.commits.values(),
    now,
  );
  const front = RecordSql.frontOf(row.front);
  const keys = RecordOps.issueKeysOf(
    sql,
    row.project,
    RecordOps.issuesFolderOf(sql),
  );
  const people = await RecordPeople.people(
    context,
    [],
    [
      ...RecordOps.assigneesOf(front),
      ...RecordSql.selectHistory(sql, path).flatMap((e) => [
        ...list(e.changed["assignees"]?.old),
        ...list(e.changed["assignees"]?.new),
      ]),
    ],
  );

  return AuditActs.byCaller(access, { now }, () => {
    // Read again inside: another import may have finished while this one read the engine.
    const now_ = IssuesImportSql.selectPathNumber(sql, path);
    if (
      now_?.kind === "issue" &&
      IssuesSql.selectRow(sql, now_.number) !== undefined
    )
      return {
        issue: IssuesOps.mustIssue(access, now_.number),
        outcome: "done",
      };
    const number =
      now_ === undefined
        ? IssuesImportSql.allocateImported(sql, path, now)
        : (IssuesImportSql.claimNumber(sql, now_.number), now_.number);
    const credit = creditor(sql, read.commits, mapping, placeholders);
    const opened = credit(read.opening.oid, "");
    const history = RecordSql.selectHistory(sql, path);
    const stateOf = (v: string | readonly string[] | null | undefined) =>
      list(v)[0] ?? null;
    const isClosed = stateOf(front[keys.state.key]) === keys.state.closed;
    const closing = isClosed
      ? history
          .filter(
            (e) =>
              stateOf(e.changed[keys.state.key]?.new) === keys.state.closed,
          )
          .at(-1)
      : undefined;
    const closer =
      closing === undefined ? null : credit(closing.sha, closing.author.name);
    const createdAt = read.opening.author.at;
    const relation = (c: Credited): Issues.AuthorRelation =>
      c.credit !== "ghost" ? "contributor" : "none";
    IssuesImportSql.insertIssue(sql, {
      number,
      title: row.title,
      body: read.text,
      author: opened.actor,
      relation: relation(opened),
      createdAt,
      updatedAt: Math.max(createdAt, row.changed_at ?? createdAt),
      closed: isClosed
        ? {
            at: closing?.at ?? row.changed_at ?? createdAt,
            by: closer?.actor ?? null,
          }
        : null,
    });
    IssuesImportSql.insertImport(
      sql,
      number,
      path,
      acting.actor.accountId,
      now,
      pinned,
    );
    IssuesImportSql.updateWalk(sql, number, read.opening.oid, false, []);
    const credited: Credited[] = [];
    const kept = (part: string, c: Credited): void => {
      IssuesImportSql.insertCredit(sql, part, number, c);
      credited.push(c);
    };
    kept("issue/" + String(number), opened);

    // Labels, as the file names them now; a name the repository lacks is made, as opening makes it.
    for (const name of list(front["labels"])) {
      const label =
        IssuesSql.selectLabelByName(sql, context.entity.repoId, name) ??
        IssuesSql.insertLabel(
          sql,
          context.entity.repoId,
          { name, color: "ededed", description: null },
          now,
        );
      IssuesSql.insertIssueLabel(sql, number, label.labelId);
    }
    for (const name of RecordOps.assigneesOf(front)) {
      const id = people.account(name);
      if (id !== null) IssuesImportSql.insertAssignee(sql, number, id);
    }

    // The parent the record settled on, by the number its file holds or its issue took.
    if (row.parent !== null) {
      const parent = IssuesImportSql.selectPathNumber(sql, row.parent);
      if (parent !== undefined)
        IssuesSql.setParent(
          sql,
          number,
          parent.number,
          IssuesImportSql.nextSubPosition(sql, parent.number),
        );
    }

    for (const c of comments) {
      const by = credit(...commentCommit(read.commits, c));
      const id = IssuesImportSql.insertComment(
        sql,
        number,
        by.actor,
        relation(by),
        c.body,
        c.added_at ?? createdAt,
      );
      kept("comment/" + String(id), by);
    }

    // The record's history of the front matter, each change its event.
    for (const e of history) {
      const by = credit(e.sha, e.author.name);
      const at = e.at;
      const events: Issues.EventData[] = [];
      const state = e.changed[keys.state.key];
      if (state !== undefined && e.created === false) {
        const was = stateOf(state.old) === keys.state.closed;
        const is = stateOf(state.new) === keys.state.closed;
        if (is && !was)
          events.push({
            event: "closed",
            stateReason: "completed",
            commitOid: e.sha,
            pull: null,
          });
        else if (was && !is) events.push({ event: "reopened" });
      }
      const labels = e.changed["labels"];
      if (labels !== undefined) {
        const before = list(labels.old);
        const after = list(labels.new);
        for (const name of after.filter((l) => !before.includes(l)))
          events.push({ event: "labeled", label: { name, color: "ededed" } });
        for (const name of before.filter((l) => !after.includes(l)))
          events.push({ event: "unlabeled", label: { name, color: "ededed" } });
      }
      const assignees = e.changed["assignees"];
      if (assignees !== undefined) {
        const before = list(assignees.old);
        const after = list(assignees.new);
        for (const [event, names] of [
          ["assigned", after.filter((a) => !before.includes(a))],
          ["unassigned", before.filter((a) => !after.includes(a))],
        ] as const)
          for (const name of names) {
            const id = people.account(name);
            if (id !== null) events.push({ event, assignee: id });
          }
      }
      for (const data of events) {
        const id = IssuesSql.insertEvent(
          sql,
          number,
          by.credit !== "ghost" ? by.actor : null,
          data,
          at,
        );
        kept("event/" + String(id), by);
      }
    }
    audit(access, number, "made", read.opening.oid, mapping, credited);
    return { issue: IssuesOps.mustIssue(access, number), outcome: "made" };
  });
}

/** What an import call did: made the issue, walked one more commit of its file, or found it done. */
interface Imported {
  readonly issue: Issues.Val;
  readonly outcome: "made" | "walked" | "done" | "recredited";
}

/** Someone credited by a commit, as the versions table names who made a change; no act of theirs here. */
const actingAs = (actor: Repo.Actor): Issues.Acting =>
  recorded({
    actor,
    act: Acts.nobody,
    role: null,
    relation: "none",
  });

/**
 * One commit more of the file's history walked into the issue (can() 1, the history 1, the text
 * then 1). Text unchanged (a front matter change, whose event the import made) moves the walk on
 * alone. The opener's own edit moves the body forward, the prior text kept as a version credited to
 * that commit. Someone else's text added after the body as it stood becomes their comment, at that
 * commit's time, and later bodies leave the block out. Someone else's rewrite is a version credited
 * to them (or ghost), never folded silently into the opener's words. The walk ends at the file's
 * tip: the body is where it ends.
 */
async function step(
  access: Repo.ContextAccess,
  path: string,
  walk: IssuesImportSql.Walk,
  now: number,
): Promise<"walked" | "done"> {
  const { context } = access;
  const { sql } = context;
  const issue = IssuesSql.selectRow(sql, walk.number);
  if (issue === undefined)
    return fail(404, "not-found", "no issue " + String(walk.number));
  // The commit pinned when the import began (an import from before 0020 was the default branch's).
  const tip = walk.tip ?? tipOf(context, null);
  const oldestFirst = (await historyOf(context, tip, path)).toReversed();
  const at =
    walk.walked === null
      ? -1
      : oldestFirst.findIndex((c) => c.oid === walk.walked);
  if (walk.walked !== null && at < 0)
    fail(
      409,
      "conflict",
      path +
        "'s history no longer has " +
        walk.walked +
        ", where its import stood",
    );
  const next = oldestFirst[at + 1];
  const mapping =
    next === undefined
      ? undefined
      : await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(
    context,
    next === undefined ? [] : [next],
    walk.at,
  );
  if (next === undefined) {
    context.storage.transactionSync(() =>
      IssuesImportSql.updateWalk(
        sql,
        walk.number,
        walk.walked,
        true,
        walk.peeled,
      ),
    );
    return "done";
  }
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, null),
    "blobs",
    { commit: next.oid, paths: [path] },
  );
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  const text = r.value.files[0]?.text;
  let body =
    text === undefined || text === null ? null : bodyOf(text, issue.title);
  for (const block of walk.peeled)
    if (body !== null)
      body = body
        .replace(block, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
  return AuditActs.byCaller(access, { now }, () => {
    const prior = IssuesSql.selectRow(sql, walk.number)?.body ?? "";
    const peeled = [...walk.peeled];
    if (body !== null && body !== prior) {
      const by = creditor(
        sql,
        new Map([[next.oid, next]]),
        mapping,
        placeholders,
      )(next.oid, "");
      const opener = IssuesImportSql.selectCredits(sql, walk.number).find(
        (c) => c.part === "issue/" + String(walk.number),
      );
      // The opener again: the same account where both are someone's (a git name changed between
      // commits is still them), the same identity where both are nobody's. Never one of each.
      const author = IssuesSql.selectRow(sql, walk.number)?.authorId;
      const same =
        opener !== undefined &&
        (opener.credit === "ghost"
          ? by.credit === "ghost" && by.source === opener.source
          : by.credit !== "ghost" && by.actor.accountId === author);
      const theirs = !same;
      const added = body.startsWith(prior)
        ? body.slice(prior.length).trim()
        : "";
      if (theirs && added !== "") {
        const id = IssuesImportSql.insertComment(
          sql,
          walk.number,
          by.actor,
          by.credit !== "ghost" ? "contributor" : "none",
          added,
          by.at ?? now,
        );
        IssuesImportSql.insertCredit(
          sql,
          "comment/" + String(id),
          walk.number,
          by,
        );
        peeled.push(added);
        audit(access, walk.number, "walked", next.oid, mapping, [by]);
      } else {
        const thing = "issue/" + String(walk.number) + "/body";
        const version = IssuesOps.keep(
          access,
          by.credit !== "ghost" ? actingAs(by.actor) : null,
          thing,
          prior,
          "import " + next.oid,
          now,
        );
        // Kept for good, past the restore window's sweep: it's who wrote what in the imported body.
        IssuesImportSql.keepForGood(sql, thing, version);
        IssuesImportSql.updateBody(sql, walk.number, body, by.at ?? now);
        IssuesImportSql.insertCredit(sql, "body/" + next.oid, walk.number, by);
        audit(access, walk.number, "walked", next.oid, mapping, [by]);
      }
    }
    IssuesImportSql.updateWalk(sql, walk.number, next.oid, false, peeled);
    return "walked";
  });
}

/**
 * An import done, credited again by the same rules from the same pinned commit (product-head,
 * rev-auth): what a fresh import would credit each part now, with the mapping as it stands. Only who
 * each part is credited to changes, its actor and its credit row; never a number, a body, a part or
 * its order, and nothing at all when every credit is as it was. Each change is in the audit entry,
 * before and after. Bounds: can() 1, the file's history 1 and its comments' 1, the mapping ≤ 4,
 * placeholders 1: 8 subrequests.
 */
async function again(
  access: Repo.ContextAccess,
  path: string,
  walk: IssuesImportSql.Walk,
  now: number,
): Promise<"done" | "recredited"> {
  const { context } = access;
  const { sql } = context;
  const stored = IssuesImportSql.selectStoredCredits(sql, walk.number);
  const tip = walk.tip ?? tipOf(context, null);
  const own = await historyOf(context, tip, path);
  const folder = stored.some((c) => c.part.startsWith("comment/"))
    ? await historyOf(context, tip, path.replace(/\.md$/, ""))
    : [];
  const commits = new Map<string, CodeEngineCommit>();
  for (const c of [...own, ...folder]) commits.set(c.oid, c);
  const mapping = await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(context, commits.values(), walk.at);
  return AuditActs.byCaller(access, { now }, () => {
    const credit = creditor(sql, commits, mapping, placeholders);
    const changes: {
      readonly part: string;
      readonly before: IssuesImportSql.StoredCredit;
      readonly after: Credited;
    }[] = [];
    let closer:
      | { readonly id: number; readonly by: Credited; readonly was: number }
      | undefined;
    // Read again inside: another call may have credited it while this one read the engine.
    for (const was of IssuesImportSql.selectStoredCredits(sql, walk.number)) {
      // A comment's commit a history push replaced is found as the import finds it.
      const name = whoOf(was.source);
      const sha = was.part.startsWith("comment/")
        ? found(commits, was.sha, name, was.at)
        : was.sha;
      const by = credit(sha, sha === null || !commits.has(sha) ? name : "");
      // The record's signer never stands as a ghost's identity, only its name; another part's
      // commit gone from the walk keeps the credit row's own.
      const is =
        sha === null || commits.has(sha)
          ? by
          : {
              ...by,
              sha: was.sha,
              source: was.part.startsWith("comment/") ? name : was.source,
            };
      const someone = is.credit !== "ghost" ? is.actor.accountId : null;
      // Ghost is account 0 on an issue or comment, none on an event or version: either is nobody.
      const held = was.accountId === 0 ? null : was.accountId;
      if (was.event === "closed") {
        const id = Number(was.part.slice("event/".length));
        if (closer === undefined || id > closer.id)
          closer = { id, by: is, was: held ?? 0 };
      }
      if (
        is.credit === was.credit &&
        is.sha === was.sha &&
        is.source === was.source &&
        is.mappedIn === was.mappedIn &&
        someone === held
      )
        continue;
      IssuesImportSql.recredit(sql, walk.number, was.part, is.actor, is);
      changes.push({ part: was.part, before: was, after: is });
    }
    if (changes.length === 0) return "done";
    // Who closed it, only while its latest close is that imported one and still names who the import
    // said: a close since (a native act) is never moved (projects-ux, rev-auth).
    if (closer !== undefined && changes.some((c) => c.after === closer.by))
      IssuesImportSql.setClosedBy(
        sql,
        walk.number,
        closer.id,
        closer.was,
        closer.by.actor,
      );
    AuditSql.entry(sql, {
      what: "import",
      who: null,
      on: { kind: "repository", id: context.entity.repoId },
      before: {
        number: walk.number,
        credits: changes.map((c) => ({
          part: c.part,
          credit: c.before.credit,
          account: c.before.accountId,
          sha: c.before.sha,
        })),
      },
      after: {
        number: walk.number,
        step: "recredited",
        mapping: mapping?.sha ?? null,
        mappedBy: mapping?.by ?? null,
        mappedBefore: mapping?.cutoff ?? null,
        credits: changes.map((c) => ({
          part: c.part,
          credit: c.after.credit,
          account: c.after.credit !== "ghost" ? c.after.actor.accountId : null,
          sha: c.after.sha,
        })),
      },
    });
    return "recredited";
  });
}

/**
 * The import's entry in the repository's audit log, in the transaction that wrote it: the issue, the
 * commit it took (the file's opening, or the walk's next), the identity mapping it relied on and who
 * committed that, and how many parts it credited each way. Ids and commits only, never the file's
 * path or an identity's words.
 */
function audit(
  access: Repo.ContextAccess,
  number: number,
  step: "made" | "walked",
  sha: string,
  mapping: Mapping | undefined,
  credited: readonly Credited[],
): void {
  const count = (k: IssuesImportSql.Credit) =>
    credited.filter((c) => c.credit === k).length;
  AuditSql.entry(access.context.sql, {
    what: "import",
    who: null,
    on: { kind: "repository", id: access.context.entity.repoId },
    before: null,
    after: {
      number,
      step,
      sha,
      mapping: mapping?.sha ?? null,
      mappedBy: mapping?.by ?? null,
      mappedBefore: mapping?.cutoff ?? null,
      credits: {
        push: count("push"),
        mapped: count("mapped"),
        placeholder: count("placeholder"),
        ghost: count("ghost"),
      },
    },
  });
}

export type { Imported };
export { MAX_IMPORT_COMMITS, MAX_IMPORT_COMMENTS, bodyOf, importIssue };
