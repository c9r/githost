// The code aspect's ops, in the Repo DO: each action's params as a surface sends them (refs by
// name) turned into the engine's (commits by oid, Repo state filled in), the engine's call under a
// code grant, and its answer as the /code path gives it. Copied from the gateway's code/routes.ts
// and code/engine.ts (resolveRef, intParam, TREE_MAX, the branches and tags pages), with JSON
// params where those read a query string. Who pushed each commit is joined from records the
// target doesn't keep yet, so `pushedBy` is null and provenance is the commit's own trailers.
import * as Acts from "../acts/acts.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeActions,
  CodeBranches,
  CodeCommit,
  CodeContents,
  CodeEngineCommit,
  CodeGitTree,
  CodeTagObject,
  CodeProvenance,
  CodeGranted,
  CodeRequest,
  SearchCodeResult,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { grantFor } from "../git/git-fetch.ts";
import { cachedRead } from "./code-cache.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { lazyFor, readableFor } from "../packs/readable-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type { CodeFailed, RepoName } from "../packs/packs.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as SearchSql from "../search/search-sql.ts";
import { absent, namedAbsent } from "./code-missing.ts";
import * as CommitsOps from "../search/commits-ops.ts";
import * as SearchOps from "../search/search-ops.ts";
import type * as Engine from "../repo/engine-port.ts";
import { callerOf, can, sameCaller } from "../repo/can.ts";
import { matchesAny } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type {
  CodeRead,
  ReadAction,
  StreamAction,
  StreamPlanned,
} from "./code.ts";

/** A read the repository could answer but this action can't: the Repo DO's `{message}`. */
class CodeFail extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const fail = (status: number, message: string): never => {
  throw new CodeFail(status, message);
};

const HEX40 = /^[0-9a-f]{40}$/;
const ABBREVIATED = /^[0-9a-f]{7,39}$/;
/** Every name a ref under `prefix` can have sorts before `prefix + TOP` (refs-sql's bound). */
/**
 * The most branch or tag tips one page sends the engine to order by date (about 0.5 MB of body).
 * Past it, the default branch and the latest pushed are ordered, and the answer says how many were
 * `listed`, with the true total.
 */
const MAX_TIPS = 5000;
/**
 * Most entries `tree` lists (#103). At the engine's 100,000 a recursive listing was 14 MB of JSON
 * and +62 MB of workerd; the UI asks for 1,000, and a whole big tree is v3 git/trees' job.
 */
const TREE_MAX = 10_000;
/** Blame's commits joined with provenance at most (the gateway's MAX_JOIN). */
const MAX_JOIN = 2000;

/**
 * The engine's grant over this repository's live packs, for `forId` (null: a signed-out reader, or
 * the Domain's own work): `code` reads; `push` also writes the repository's prefix (a merge's pack).
 */
async function codeGrant(
  context: Repo.Context,
  forId: number | null,
  purpose: "code" | "push" = "code",
  pull: number | null = null,
  reading: readonly Repo.Oid[] | null = null,
): Promise<CodeGranted> {
  // A read of a pull whose head is a fork's borrows the head's packs for this one grant (1 call),
  // unless everything it reads (`reading`; null: not known) is stored here.
  return grantWith(
    context,
    forId,
    purpose,
    await ForksOps.borrowedFor(context, pull, reading),
  );
}

/**
 * codeGrant with a fork head's keys already lent: a merge asks the head once for all its calls.
 * Every live pack is granted; the hidden ones are `lazy` (readable-ops lazyFor). A borrowed key is
 * never lazy: a fork's hidden packs are its own repository's to judge, and the flag doesn't travel
 * with a loan.
 */
async function grantWith(
  context: Repo.Context,
  forId: number | null,
  purpose: "code" | "push",
  borrowed: readonly string[],
): Promise<CodeGranted> {
  const packs = PacksSql.select(context.sql);
  const granted = await grantFor(context, purpose, forId, packs, borrowed);
  return { ...granted, lazy: lazyFor(context, packs) };
}

/** The ids `params` names for the engine to read, or null when it names none. */
function oidsIn(params: Engine.Params): readonly Repo.Oid[] | null {
  const oids = Object.values(params)
    .flat()
    .filter((v): v is string => typeof v === "string" && HEX40.test(v));
  return oids.length === 0 ? null : oids;
}

/** HEAD's branch (RefsSql.selectHead). Undefined when there are no branches. */
function headRef(context: Repo.Context): string | undefined {
  return RefsSql.selectHead(context.sql, context.entity.defaultBranch);
}

/** `refs/pull/<n>/head`, GitHub's name for a pull request's head. */
const PULL_HEAD = /^refs\/pull\/(\d+)\/head$/;

/**
 * A ref name, short branch or tag name, or full commit id → the commit id (tags peeled), or
 * undefined if nothing matches. Abbreviated ids are the engine's to find (resolveAll).
 */
function resolveRef(
  sql: SqlStorage,
  repoId: number,
  want: string,
): { ref: string; oid: string; byId?: true } | undefined {
  for (const name of [want, `refs/heads/${want}`, `refs/tags/${want}`]) {
    const r = RefsSql.select(sql, name);
    if (r !== undefined) return { ref: name, oid: r.peeled ?? r.oid };
  }
  // A pull request's head, as git fetch sees it here (git-sql's advertisement): one whose head is
  // stored in this repository.
  const pull = PULL_HEAD.exec(want);
  if (pull !== null) {
    const row = PullsSql.selectRow(sql, Number(pull[1]));
    if (
      row !== undefined &&
      (row.headRepoId === repoId ||
        ForksSql.holdsHead(sql, row.number, row.headOid))
    )
      return { ref: want, oid: row.headOid };
  }
  if (HEX40.test(want)) return { ref: want, oid: want, byId: true };
  return undefined;
}

/**
 * `ref` (absent, empty or `HEAD`: HEAD's branch, as git and GitHub read it) → its commit; 404 for
 * an empty repository or an unknown ref, 422 for an ambiguous abbreviated id.
 */
async function resolve(
  call: CodeCall,
  ref: string | undefined,
): Promise<Resolved> {
  const [r] = await resolveAll(call, [ref]);
  return r;
}

/**
 * Each of `refs` resolved as `resolve` does, with every abbreviated id no ref is named looked up
 * in one engine call (lookUp): a compare's base and head cost one between them.
 */
async function resolveAll<const T extends readonly (string | undefined)[]>(
  call: CodeCall,
  refs: T,
): Promise<{ [K in keyof T]: Resolved }> {
  const { context } = call;
  const wants = refs.map((ref) =>
    ref !== undefined && ref !== "" && ref !== "HEAD"
      ? ref
      : (headRef(context) ?? fail(404, "repository is empty")),
  );
  const found = wants.map((want) =>
    resolveRef(context.sql, context.entity.repoId, want),
  );
  // Any case, as git takes it; the engine is asked, and answers, in lower case.
  const short = wants
    .filter(
      (want, i) =>
        found[i] === undefined && ABBREVIATED.test(want.toLowerCase()),
    )
    .map((want) => want.toLowerCase());
  const commits = short.length === 0 ? {} : await lookUp(call, short);
  const resolved = wants.map((want, i): Resolved => {
    const r = found[i] ?? byPrefix(want, commits[want.toLowerCase()]);
    if (r.byId === true) byId(call, r.oid);
    return { ref: r.ref, oid: r.oid };
  });
  // One answer per ref, in order: the mapped tuple type is the array map made.
  return resolved as { [K in keyof T]: Resolved };
}

/** A ref as the read names it, and its commit. */
interface Resolved {
  readonly ref: string;
  readonly oid: string;
}

/**
 * An abbreviated id's commit, from the engine's candidates: 404 for none, and for two or more the
 * 422 git gives, naming them (`git rev-parse`'s "short object ID … is ambiguous").
 */
function byPrefix(
  want: string,
  candidates: readonly string[] | undefined,
): { ref: string; oid: string; byId: true } {
  const [oid, other] = candidates ?? [];
  if (oid === undefined) return fail(404, `unknown ref ${want}`);
  if (other !== undefined)
    return fail(
      422,
      `short SHA ${want} is ambiguous: it could be any of ${(candidates ?? []).join(", ")}`,
    );
  return { ref: want, oid, byId: true };
}

/**
 * The commits each abbreviated id in `prefixes` starts (the engine's `prefix`, one call over every
 * pack's index), only those a read by id may be given. Never kept in the code cache: a push can
 * make one ambiguous without changing the cache's epoch.
 */
async function lookUp(
  call: CodeCall,
  prefixes: readonly string[],
): Promise<Record<string, string[]>> {
  const { context } = call;
  const readable = readableFor(context, [], true);
  const params: Engine.Params = {
    prefixes: [...new Set(prefixes)],
    ...(readable === undefined ? {} : { readable }),
  };
  const answer = await context.ports.engine.code<
    CodeActions["prefix"]["answer"]
  >(await codeGrant(context, call.forId, "code", call.pull), "prefix", params);
  if (!answer.ok)
    throw new EngineFail(answer.status, {
      ...answer.detail,
      error: answer.message,
    });
  return answer.value.commits;
}

/**
 * The caller named `oid` by its id: the engine answers its read as if it had never been pushed
 * unless something in the repository reaches it (ReadableOps.readableFor).
 */
function byId(call: CodeCall, oid: string): void {
  call.named?.add(oid);
}

/** `params` with the check for the ids `call` named, when any needs one. */
function checked(call: CodeCall, params: Engine.Params): Engine.Params {
  const readable =
    call.named === undefined
      ? undefined
      : readableFor(call.context, call.named);
  return readable === undefined ? params : { ...params, readable };
}

// --- Params, as JSON: a wrong type is the caller's 400 ---

type Params = Readonly<Record<string, unknown>>;

function optString(p: Params, k: string): string | undefined {
  const v = p[k];
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : fail(400, `${k} must be a string`);
}

function needString(p: Params, k: string): string {
  return optString(p, k) ?? fail(400, `${k} is required`);
}

function optBool(p: Params, k: string): boolean {
  const v = p[k];
  if (v === undefined || v === null) return false;
  return typeof v === "boolean" ? v : fail(400, `${k} must be a boolean`);
}

/**
 * `ignoreWhitespace` for a diff the engine builds: sent only when asked for, so an ordinary diff's
 * params (and its key in the code cache) are what they always were, and the two never share a key.
 */
function whitespace(p: Params): { ignoreWhitespace?: true } {
  return optBool(p, "ignoreWhitespace") ? { ignoreWhitespace: true } : {};
}

/** An integer parameter in 0..max; absent and 0 both mean `def` (the gateway's intParam). */
function intParam(p: Params, k: string, def: number, max: number): number {
  const v = p[k];
  const n = v === undefined || v === null ? def : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0)
    return fail(400, "bad integer parameter");
  return n === 0 ? def : Math.min(n, max);
}

/** Blame's ranges: [[start, end], …], 1-based, start ≤ end; null for the whole file. */
function rangesParam(p: Params): [number, number][] | null {
  const v = p.ranges;
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) return fail(400, "ranges must look like [[1, 10]]");
  return v.map((r: unknown): [number, number] => {
    if (!Array.isArray(r) || r.length !== 2)
      return fail(400, "ranges must look like [[1, 10]]");
    const a: unknown = r[0];
    const b: unknown = r[1];
    return typeof a === "number" &&
      typeof b === "number" &&
      Number.isInteger(a) &&
      Number.isInteger(b) &&
      a >= 1 &&
      b >= a
      ? [a, b]
      : fail(400, "ranges are 1-based, start <= end");
  });
}

/** README links: URL templates with `{path}`, strings only. */
function linksParam(p: Params): Record<string, string> | undefined {
  const v = p.links;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v))
    return fail(400, "links must be an object");
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v))
    if (k === "blob" || k === "tree" || k === "raw") {
      if (typeof x !== "string")
        return fail(400, `links.${k} must be a string`);
      out[k] = x;
    }
  return out;
}

// --- Who pushed each commit ---

/**
 * A commit's provenance: who first pushed it and for whom (its commit_pushes row, when githost saw
 * the push), the session stored with it, then its Agent-Session trailers (claimed by the commit),
 * each URL once. The chain is kept by id: it answers null with `chain_ids` for a front to name.
 */
function provenanceOf(
  sessions: readonly string[] | undefined,
  row: ProvenanceSql.CommitPush | undefined,
): CodeProvenance {
  const stored =
    row?.session != null && row.sessionVia !== null
      ? [{ url: row.session, via: row.sessionVia }]
      : [];
  const seen = new Set(stored.map((s) => s.url));
  const trailers = (sessions ?? [])
    .filter((url) => !seen.has(url))
    // A squash's trailers are what it carried from the pull: its commits' and its stored sessions.
    .map((url) => ({
      url,
      via: row?.squashed === true ? ("squash" as const) : ("trailer" as const),
    }));
  const login = row?.act.login ?? null;
  const kind = row === undefined ? null : Acts.kindOf(row.act);
  const owner =
    kind === "agent" &&
    row !== undefined &&
    row.ownerId !== null &&
    login !== null
      ? { login: login.split("/")[0] ?? login, id: row.ownerId }
      : null;
  return {
    pushed_by:
      row === undefined || login === null
        ? null
        : {
            login,
            id: row.agentId,
            type: kind === "agent" ? "Bot" : "User",
            kind: Acts.kindOf(row.act),
          },
    on_behalf_of: owner,
    // The chain's ids only: a front names them (GET …/provenance/{ref}), never a shorter list.
    chain: row !== undefined && row.act.chain.length > 0 ? null : [],
    chain_ids: row === undefined ? [] : [...row.act.chain],
    sessions: [...stored, ...trailers],
    ...(row?.origin != null ? { origin: row.origin } : {}),
  };
}

/**
 * The engine's commit on the /code path: `sessions` dropped, who pushed it joined. Its `tree` is
 * kept (REST's commit.tree, in a list as on one commit).
 */
function joinCommit<T extends CodeEngineCommit>(
  c: T,
  rows: ReadonlyMap<string, ProvenanceSql.CommitPush>,
): Omit<T, "sessions"> & CodeCommit {
  const { sessions, ...rest } = c;
  const row = rows.get(c.oid);
  return {
    ...rest,
    pushedBy:
      row === undefined || row.act.login === null
        ? null
        : { agent: row.act.login, at: row.at, seq: row.seq, ref: row.ref },
    provenance: provenanceOf(sessions, row),
  };
}

/** Commits with who pushed each: one local read over their rows. */
function joinCommits<T extends CodeEngineCommit>(
  call: CodeCall,
  commits: readonly T[],
): (Omit<T, "sessions"> & CodeCommit)[] {
  const rows = ProvenanceSql.selectCommitPushes(
    call.context.sql,
    commits.slice(0, MAX_JOIN).map((c) => c.oid),
  );
  return commits.map((c) => joinCommit(c, rows));
}

type BlameCommits = CodeActions["blame"]["answer"]["commits"];

/** Blame's commits: provenance for the first MAX_JOIN, and no raw `sessions` on any. */
function joinBlame(
  call: CodeCall,
  commits: Readonly<Record<string, CodeEngineCommit>>,
): {
  commits: BlameCommits;
  truncated: boolean;
} {
  const entries = Object.entries(commits);
  const rows = ProvenanceSql.selectCommitPushes(
    call.context.sql,
    entries.slice(0, MAX_JOIN).map(([oid]) => oid),
  );
  const out: BlameCommits = {};
  let n = 0;
  for (const [oid, c] of entries) {
    const { tree: _tree, sessions, ...rest } = c;
    out[oid] =
      n < MAX_JOIN
        ? { ...rest, provenance: provenanceOf(sessions, rows.get(oid)) }
        : rest;
    n++;
  }
  return { commits: out, truncated: n > MAX_JOIN };
}

// --- The actions ---

/** What an action needs beyond its params: the Domain, its engine, whom the read serves. */
interface CodeCall {
  readonly context: Repo.Context;
  /** The principal the grant names, or null for a signed-out reader. */
  readonly forId: number | null;
  /** The repository as the surface named it: markdown's references link under it. */
  readonly repo: RepoName;
  /** The pull request the read is for, when its head may be a fork's (its grant borrows it). */
  readonly pull: number | null;
  /** Who asks, for a read another repository decides too (a compare's `headRepoId`). */
  readonly access?: Repo.ContextAccess;
  /** The repository a compare's `head` is a branch of; null: the name it was given has none. */
  readonly headRepoId?: number | null;
  /**
   * The ids the caller named rather than refs (byId), checked before the engine reads them
   * (checked). Each read's own: readAction and planStream start it.
   */
  readonly named?: Set<string>;
}

/** The engine's JSON for `action` under a fresh code grant; its refusal is the action's failure. */
async function engine<T>(
  call: CodeCall,
  action: CodeRequest["action"],
  params: Engine.Params,
): Promise<T> {
  const { context } = call;
  // The check for the ids the caller named is a param too, so an answer kept from before a scan
  // found one unreachable, or before a pack holding it was listed, is never the one given after.
  params = checked(call, params);
  // The engine's answer is a function of its params (oids, never refs), so it's kept by them: a
  // hot read reaches the engine once a day, or after a repack drops packs (code-cache.ts).
  const answer = await cachedRead<T>(
    context.env.reads,
    {
      repoId: context.entity.repoId,
      epoch: PacksSql.selectCacheEpoch(context.sql),
    },
    action,
    params,
    async () =>
      context.ports.engine.code<T>(
        await codeGrant(context, call.forId, "code", call.pull, oidsIn(params)),
        action,
        params,
      ),
  );
  if (answer.ok) return answer.value;
  throw new EngineFail(answer.status, {
    ...answer.detail,
    error: answer.message,
  });
}

/** The engine's refusal: its whole `{error, …}`, passed on. */
class EngineFail extends Error {
  constructor(
    readonly status: number,
    readonly value: { error: string; [k: string]: unknown },
  ) {
    super(value.error);
  }
}

/** One JSON action: its answer, or its failure (an engine refusal or the Repo DO's own). */
async function readAction(
  read: CodeCall,
  action: ReadAction,
  params: Params,
): Promise<CodeRead> {
  const call: CodeCall = { ...read, named: new Set() };
  try {
    return { ok: true, value: await answerOf(call, action, params) };
  } catch (error) {
    // A pull whose fork was deleted, its head not kept here: what happened, never the engine's missing object.
    const gone =
      read.pull === null
        ? null
        : PullsSql.headGoneWhy(
            read.context.sql,
            read.context.entity.repoId,
            read.pull,
          );
    if (gone !== null)
      return {
        ok: false,
        status: 409,
        value: { error: gone, type: "head-gone" },
      };
    const id =
      error instanceof HttpError && error.status === 502
        ? namedAbsent(error.message, params)
        : undefined;
    const failed = failureOf(
      id === undefined ? error : new CodeFail(404, absent(id)),
    );
    if (failed === undefined) throw error;
    return failed;
  }
}

function failureOf(error: unknown): CodeFailed | undefined {
  if (error instanceof CodeFail)
    return {
      ok: false,
      status: error.status,
      value: { message: error.message },
    };
  if (error instanceof EngineFail)
    return { ok: false, status: error.status, value: error.value };
  return undefined;
}

async function answerOf(
  call: CodeCall,
  action: ReadAction,
  p: Params,
): Promise<CodeActions[ReadAction]["answer"]> {
  switch (action) {
    case "blobs":
      return blobs(call, p);
    case "contents":
      return contents(call, p);
    case "gitTree":
      return gitTree(call, p);
    case "gitTag":
      return gitTag(call, p);
    case "tree":
      return tree(call, p);
    case "treeCommits":
      return treeCommits(call, p);
    case "log":
      return log(call, p);
    case "history":
      return history(call, p);
    case "commit":
      return commit(call, p);
    case "compare":
      return compare(call, p);
    case "diff":
      return diff(call, p);
    case "blame":
      return blame(call, p);
    case "highlight":
      return highlight(call, p);
    case "readme":
      return readme(call, p);
    case "markdown":
      return markdown(call, p);
    case "branches":
      return branches(call, p);
    case "tags":
      return tags(call, p);
    case "search":
      return search(call, p);
    case "searchCommits":
      return searchCommits(call, p);
    case "searchIndex":
      return searchIndex(call);
  }
}

type Answer<A extends keyof CodeActions> = Promise<CodeActions[A]["answer"]>;

/**
 * Whether a search's `fork: "only"` leaves this repository out: it isn't a fork. Asked once the
 * caller is known to read it, so the answer tells nobody else.
 */
function leftOut(call: CodeCall, p: Params): boolean {
  const fork = optString(p, "fork");
  if (fork !== undefined && fork !== "only") return fail(422, "fork is only");
  return fork === "only" && call.context.entity.parentId === null;
}

/** As GitHub: only the first 1,000 results of a search are served. */
const SEARCH_MAX_RESULTS = 1000;
const SEARCH_PER_PAGE = 30;
const SEARCH_MAX_PER_PAGE = 100;
/** The longest query searched (the web's own bound). */
const SEARCH_MAX_QUERY = 256;

/**
 * Code search over HEAD's branch: the index's manifest read, and a build asked for when it's behind
 * (SearchOps.ask, at most once per SEARCH_ASK_MS); then one engine call over its segments, under a
 * code grant. Nothing indexed yet: no call, no matches, `behind`.
 */
async function search(call: CodeCall, p: Params): Answer<"search"> {
  const q = needString(p, "q").trim();
  if (q === "") return fail(422, "a search needs words");
  if (q.length > SEARCH_MAX_QUERY)
    return fail(
      422,
      `a search is at most ${String(SEARCH_MAX_QUERY)} characters`,
    );
  const page = intParam(p, "page", 1, Number.MAX_SAFE_INTEGER);
  const perPage = intParam(p, "per_page", SEARCH_PER_PAGE, SEARCH_MAX_PER_PAGE);
  if ((page - 1) * perPage >= SEARCH_MAX_RESULTS)
    return fail(
      422,
      `only the first ${String(SEARCH_MAX_RESULTS)} search results are available`,
    );
  if (leftOut(call, p))
    return {
      total_count: 0,
      incomplete_results: false,
      items: [],
      indexed: null,
      behind: false,
    };
  const { context } = call;
  const { manifest, behind } = context.storage.transactionSync(() =>
    SearchOps.ask(context, Date.now()),
  );
  const empty = { total_count: 0, incomplete_results: behind, items: [] };
  if (manifest.indexed === null || manifest.segments.length === 0)
    return { ...empty, indexed: manifest.indexed, behind };
  let found: SearchCodeResult;
  try {
    found = await context.ports.engine.searchCode({
      ...(await codeGrant(context, call.forId)),
      commit: manifest.indexed,
      segments: manifest.segments.map((s) => s.key),
      q,
      page,
      per_page: perPage,
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 422)
      return fail(422, error.message);
    throw error;
  }
  return {
    ...found,
    incomplete_results: found.incomplete_results || behind,
    indexed: manifest.indexed,
    behind,
  };
}

/** What the code index holds: the Repo's own manifest (search/search-sql.ts), no engine call. */
function searchIndex(call: CodeCall): Answer<"searchIndex"> {
  const m = SearchSql.selectStatus(call.context.sql);
  return Promise.resolve({
    indexed: m.indexed,
    updatedAt: m.updatedAt,
    segments: m.segments.length,
    documents: m.segments.reduce((n, x) => n + x.docs, 0),
    bytes: m.segments.reduce((n, x) => n + x.bytes, 0),
    stats: m.stats,
  });
}

/** Commit search over the Repo's own index of HEAD's branch's history (search/commits-ops.ts). */
function searchCommits(call: CodeCall, p: Params): Answer<"searchCommits"> {
  const q = needString(p, "q").trim();
  if (q === "") return fail(422, "a search needs words or qualifiers");
  if (q.length > SEARCH_MAX_QUERY)
    return fail(
      422,
      `a search is at most ${String(SEARCH_MAX_QUERY)} characters`,
    );
  const sort = optString(p, "sort");
  if (sort !== undefined && sort !== "author-date" && sort !== "committer-date")
    return fail(422, "sort is author-date or committer-date");
  const order = optString(p, "order");
  if (order !== undefined && order !== "asc" && order !== "desc")
    return fail(422, "order is asc or desc");
  if (leftOut(call, p))
    return Promise.resolve({
      total_count: 0,
      incomplete_results: false,
      items: [],
      indexed: null,
    });
  const { context } = call;
  const found = context.storage.transactionSync(() =>
    CommitsOps.search(
      context,
      {
        q,
        ...(sort === undefined ? {} : { sort }),
        ...(order === undefined ? {} : { order }),
        page: intParam(p, "page", 1, Number.MAX_SAFE_INTEGER),
        per_page: intParam(p, "per_page", SEARCH_PER_PAGE, SEARCH_MAX_PER_PAGE),
      },
      Date.now(),
    ),
  );
  if ("invalid" in found) return fail(422, found.invalid);
  return Promise.resolve(found);
}

async function tree(call: CodeCall, p: Params): Answer<"tree"> {
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  // At most `limit` entries (default and most TREE_MAX); past it `truncated` (#103).
  const t = await engine<Omit<CodeActions["tree"]["answer"], "ref">>(
    call,
    "tree",
    {
      commit: oid,
      path: optString(p, "path") ?? "",
      recursive: optBool(p, "recursive"),
      limit: intParam(p, "limit", TREE_MAX, TREE_MAX),
    },
  );
  return { ref, ...t };
}

/** A name list parameter: strings only, at most 1,000 (the engine's own cap). */
function namesParam(p: Params): string[] | undefined {
  const v = p.names;
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > 1000 ||
    !v.every((n) => typeof n === "string")
  )
    return fail(400, "names must be at most 1000 strings");
  return v;
}

/**
 * Each entry's last commit in the folder at `ref`: one bounded engine walk, its commits joined
 * with who pushed them. Names the walk didn't reach are absent (`complete` false), never guessed.
 */
async function treeCommits(call: CodeCall, p: Params): Answer<"treeCommits"> {
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  const names = namesParam(p);
  const t = await engine<{
    entries: Record<string, string>;
    commits: Record<string, CodeEngineCommit>;
    complete: boolean;
    scanned: number;
    before: number | null;
  }>(call, "tree-commits", {
    commit: oid,
    path: optString(p, "path") ?? "",
    ...(names === undefined ? {} : { names }),
  });
  const joined = joinCommits(call, Object.values(t.commits));
  return {
    ref,
    commit: oid,
    entries: t.entries,
    commits: Object.fromEntries(joined.map((c) => [c.oid, c])),
    complete: t.complete,
    scanned: t.scanned,
    before: t.before,
  };
}

/** Commits from `ref`, newest first; an empty repository has none. */
async function log(call: CodeCall, p: Params): Answer<"log"> {
  const ref = optString(p, "ref");
  if ((ref === undefined || ref === "") && headRef(call.context) === undefined)
    return [];
  const { oid } = await resolve(call, ref);
  const commits = await engine<CodeEngineCommit[]>(call, "log", {
    start: [oid],
    limit: intParam(p, "limit", 50, 500),
    after: optString(p, "after") ?? null,
    ...(p["noMerges"] === true ? { noMerges: true } : {}),
  });
  // Each landing merge's pull request, as GitHub's commit view names it: one local read.
  const landings = [
    ...new Set(
      commits.flatMap((c) => (c.landedIn === undefined ? [] : [c.landedIn])),
    ),
  ];
  const pulls = new Map(
    landings.length === 0
      ? []
      : PullsSql.selectMergedAs(call.context.sql, landings).map((m) => [
          m.mergedOid,
          m.number,
        ]),
  );
  return joinCommits(call, commits).map((c) => {
    const n = c.landedIn === undefined ? undefined : pulls.get(c.landedIn);
    return n === undefined ? c : { ...c, landedPull: n };
  });
}

/** A path's history, a page at a time; `next` is the engine's cursor. */
async function history(call: CodeCall, p: Params): Answer<"history"> {
  const ref = optString(p, "ref");
  if ((ref === undefined || ref === "") && headRef(call.context) === undefined)
    return { commits: [], next: null, scanned: 0 };
  const { oid } = await resolve(call, ref);
  const cursor = optString(p, "cursor");
  // The walk's frontier, as the last page gave it back: commits the caller names.
  for (const c of cursor?.split(",") ?? []) if (c !== "") byId(call, c);
  const h = await engine<
    Omit<CodeActions["history"]["answer"], "commits"> & {
      commits: CodeEngineCommit[];
    }
  >(call, "history", {
    start: [oid],
    path: optString(p, "path") ?? "",
    limit: intParam(p, "limit", 50, 500),
    ...(cursor !== undefined ? { cursor } : {}),
  });
  return { ...h, commits: joinCommits(call, h.commits) };
}

/** A commit against its first parent; `hl` adds highlighting tokens to its files. */
/**
 * `call` for a read of commit `oid` that anyone may name: it keeps its pull, and so borrows a fork
 * head's packs, only for a commit that pull brings, among the first PULL_COMMITS its Commits tab
 * lists. Any other reads this repository alone, so naming a pull opens no more of a private fork
 * than its author offered. A head that lends nothing now leaves this repository too: a merged
 * pull's commits are here. 1 engine read, for a fork's pull alone.
 */
async function borrowingFor(call: CodeCall, oid: string): Promise<CodeCall> {
  if (call.pull === null) return call;
  const { sql, entity } = call.context;
  const here = { ...call, pull: null };
  const row = PullsSql.selectRow(sql, call.pull);
  if (row === undefined || row.headRepoId === entity.repoId) return here;
  const sides = pullSides(call);
  try {
    // The pull's own sides, which the caller doesn't name: kept for every commit asked about.
    const sideOnly: CodeCall = {
      context: call.context,
      forId: call.forId,
      repo: call.repo,
      pull: call.pull,
    };
    const brought = await engine<{ commits: CodeEngineCommit[] }>(
      sideOnly,
      "compare",
      {
        base: sides.base.oid,
        head: sides.head.oid,
        page: 1,
        perPage: PULL_COMMITS,
        files: false,
        hl: false,
      },
    );
    if (!brought.commits.some((c) => c.oid === oid)) return here;
    // The pull's own commit, from its fork: no set of this repository's vouches for it.
    call.named?.delete(oid);
    return call;
  } catch (error) {
    const refused =
      error instanceof EngineFail ||
      (error instanceof HttpError && error.status === 422);
    if (!refused) throw error;
    return here;
  }
}

async function commit(asked: CodeCall, p: Params): Answer<"commit"> {
  // A branch or tag name too (REST's /commits/:ref), resolved here as every other read's.
  const { oid } = await resolve(asked, needString(p, "oid"));
  const call = await borrowingFor(asked, oid);
  const c = await engine<
    Omit<CodeActions["commit"]["answer"], "pushedBy" | "provenance"> &
      CodeEngineCommit
  >(call, "commit", { oid, hl: optBool(p, "hl"), ...whitespace(p) });
  const [joined] = joinCommits(call, [c]);
  return joined === undefined
    ? fail(404, "unknown commit")
    : { ...joined, tree: c.tree };
}

/** GitHub's: a pull request lists at most 250 commits and 3000 files; past them, empty pages. */
const PULL_COMMITS = 250;
const PULL_FILES = 3000;
/** A pull's page when the caller gives none: GitHub's 30. */
const PULL_PER_PAGE = 30;

/**
 * The pull request `call` names, as its files, commits and text compare it: its head, and its base
 * branch's tip while it's open (the recorded base once it's merged or closed, as GitHub shows a
 * closed pull's diff). 404 when there's no such pull request; 410 once a removal let go of its
 * commits.
 */
function pullSides(call: CodeCall): {
  readonly base: { readonly ref: string; readonly oid: string };
  readonly head: { readonly ref: string; readonly oid: string };
} {
  const { sql } = call.context;
  const n = call.pull ?? fail(400, "pull is required");
  const row = PullsSql.selectRow(sql, n);
  if (row === undefined) return fail(404, "pull request not found");
  // Its commits went with a commit removed for good (packs/removal-ops.ts): nothing to compare.
  if (PullsSql.isLetGo(sql, n))
    return fail(
      410,
      "this pull request's commits were removed from the repository for good, so its changes can't be shown",
    );
  const open =
    row.mergedAt === null && IssuesSql.selectRow(sql, n)?.state === "open";
  const baseRef = "refs/heads/" + row.baseRef;
  const tip = open ? RefsSql.select(sql, baseRef)?.oid : undefined;
  return {
    base: { ref: baseRef, oid: tip ?? row.baseOid },
    // A pull pushed for review (refs/for) has no head branch: its ref is the pull's own.
    head: {
      ref:
        row.headRef === ""
          ? "refs/pull/" + String(n) + "/head"
          : "refs/heads/" + row.headRef,
      oid: row.headOid,
    },
  };
}

/** Whether `p` asks for a pull's own sides: `pull` given, and neither base nor head. */
const ofPull = (call: CodeCall, p: Params): boolean =>
  call.pull !== null &&
  (p.base === undefined || p.base === null) &&
  (p.head === undefined || p.head === null);

/**
 * A page of at most `per` within the first `cap` items: the page's start, and how many of it may
 * be shown (0 past the cap).
 */
function withinCap(
  page: number,
  per: number,
  cap: number,
): { readonly keep: number } {
  return { keep: Math.max(0, Math.min(per, cap - (page - 1) * per)) };
}

/**
 * Branch `want` of repository `headRepoId`, in this one's fork network, as the caller reads it there:
 * its tip, and that repository's packs lent for one read. A branch alone, never an id: the tip is
 * what the lender answers it has. 404 with one sentence for a repository that doesn't exist, isn't
 * in the network, can't be read by the caller or has no such branch, so it says nothing of which.
 * can() ≤2 for who asks (an agent's act), the loan 1.
 */
async function borrowedHead(
  call: CodeCall,
  headRepoId: number | null,
  want: string,
): Promise<{ readonly head: Resolved; readonly keys: readonly string[] }> {
  const { context, access } = call;
  const branch = want.replace(/^refs\/heads\//, "");
  const none = (): never =>
    fail(
      404,
      `no branch ${branch} that you can read in that repository, in this one's fork network`,
    );
  const networkId = ForksSql.selectNetwork(context.sql);
  if (access === undefined || headRepoId === null || networkId === undefined)
    return none();
  const { subject, act } = await can(access, "contents:read");
  const lent = await context.ports.forks
    .upstream(
      headRepoId,
      { repoId: context.entity.repoId, visibility: context.entity.visibility },
      networkId,
      branch,
      act,
      // A visitor has no claims to go with the loan: the lender reads as no one, so a public one.
      subject.accountId === null
        ? null
        : sameCaller(callerOf(access), {
            accountId: subject.accountId,
            ownerId: subject.ownerId,
          }),
    )
    .catch((error: unknown) => {
      // Less widely read than this one: the lender says so before it asks who reads, so it isn't passed on.
      if (error instanceof HttpError && error.status === 422)
        return "refused" as const;
      throw error;
    });
  if (lent === "unreadable" || lent === "refused") return none();
  const oid = lent.tip ?? null;
  if (oid === null) return none();
  return { head: { ref: "refs/heads/" + branch, oid }, keys: lent.keys };
}

/**
 * engine(), with another repository's packs lent for the read. Never from the code cache, which is
 * this repository's readers': they may not read the one that lent them.
 */
async function engineAcross<T>(
  call: CodeCall,
  borrowed: readonly string[],
  action: CodeRequest["action"],
  params: Engine.Params,
): Promise<T> {
  const answer = await call.context.ports.engine.code<T>(
    await grantWith(call.context, call.forId, "code", borrowed),
    action,
    checked(call, params),
  );
  if (answer.ok) return answer.value;
  throw new EngineFail(answer.status, {
    ...answer.detail,
    error: answer.message,
  });
}

async function compare(call: CodeCall, p: Params): Answer<"compare"> {
  if (ofPull(call, p)) {
    // A pull's commits (GET /pulls/:n/commits): its own sides, at most PULL_COMMITS in all.
    const sides = pullSides(call);
    const page = intParam(p, "page", 1, 1_000_000);
    const perPage = intParam(p, "perPage", PULL_PER_PAGE, 100);
    const cmp = await engine<
      Omit<
        CodeActions["compare"]["answer"],
        "commits" | "baseRef" | "headRef"
      > & {
        commits: CodeEngineCommit[];
      }
    >(call, "compare", {
      base: sides.base.oid,
      head: sides.head.oid,
      page,
      perPage,
      files: false,
      hl: false,
    });
    const { keep } = withinCap(page, perPage, PULL_COMMITS);
    return {
      ...cmp,
      baseRef: sides.base.ref,
      headRef: sides.head.ref,
      commits: joinCommits(call, cmp.commits.slice(0, keep)),
      truncated: cmp.totalCommits > PULL_COMMITS,
    };
  }
  const across =
    call.headRepoId !== undefined &&
    call.headRepoId !== call.context.entity.repoId
      ? await borrowedHead(call, call.headRepoId, needString(p, "head"))
      : null;
  const [base, head] =
    across === null
      ? await resolveAll(call, [
          needString(p, "base"),
          needString(p, "head"),
        ] as const)
      : [await resolve(call, needString(p, "base")), across.head];
  const files = p.files;
  const path = optString(p, "path");
  const params: Engine.Params = {
    base: base.oid,
    head: head.oid,
    page: intParam(p, "page", 1, 1_000_000),
    perPage: intParam(p, "perPage", 250, 250),
    // hl: files[] carry per-line highlighting tokens (docs/api/repositories.md, "Compare").
    hl: optBool(p, "hl"),
    ...(files !== undefined && files !== null
      ? { files: optBool(p, "files") }
      : {}),
    // path: that one file's diff, under the one-file budget (a page's "Load diff").
    ...(path !== undefined ? { path } : {}),
    ...whitespace(p),
  };
  type Compared = Omit<
    CodeActions["compare"]["answer"],
    "commits" | "baseRef" | "headRef"
  > & { commits: CodeEngineCommit[] };
  const cmp =
    across === null
      ? await engine<Compared>(call, "compare", params)
      : await engineAcross<Compared>(call, across.keys, "compare", params);
  return {
    ...cmp,
    baseRef: base.ref,
    headRef: head.ref,
    commits: joinCommits(call, cmp.commits),
  };
}

/**
 * A commit's or a pull request's changed files, a page of at most 100 (the gateway's Files changed
 * and commit pages): from merge-base(base, head) with `base`, else from head's first parent.
 */
async function diff(call: CodeCall, p: Params): Answer<"diff"> {
  if (ofPull(call, p)) {
    // A pull's files (GET /pulls/:n/files): from the merge base, at most PULL_FILES in all; a page
    // past them asks the engine for the sums only.
    const sides = pullSides(call);
    const page = intParam(p, "page", 1, 1_000_000);
    const perPage = intParam(p, "perPage", PULL_PER_PAGE, 100);
    const { keep } = withinCap(page, perPage, PULL_FILES);
    const out = await engine<CodeActions["diff"]["answer"]>(call, "diff", {
      head: sides.head.oid,
      base: sides.base.oid,
      page: keep === 0 ? 1 : page,
      perPage: keep === 0 ? 0 : perPage,
      stats: optBool(p, "stats"),
      hl: optBool(p, "hl"),
      ...whitespace(p),
    });
    return {
      ...out,
      files: out.files.slice(0, keep),
      truncated: out.totalFiles > PULL_FILES,
    };
  }
  const baseName = optString(p, "base");
  const [head, base] = await resolveAll(
    call,
    baseName === undefined
      ? ([needString(p, "head")] as const)
      : ([needString(p, "head"), baseName] as const),
  );
  return await engine<CodeActions["diff"]["answer"]>(call, "diff", {
    head: head.oid,
    ...(base === undefined ? {} : { base: base.oid }),
    page: intParam(p, "page", 1, 1_000_000),
    // 0 is meaningful here: no files, only the sums (`stats`), as a commit page asks.
    perPage: p.perPage === 0 ? 0 : intParam(p, "perPage", 100, 100),
    stats: optBool(p, "stats"),
    hl: optBool(p, "hl"),
    ...whitespace(p),
  });
}

async function blame(call: CodeCall, p: Params): Answer<"blame"> {
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  const path = optString(p, "path") ?? "";
  if (path === "") return fail(400, "path is required");
  const out = await engine<
    Omit<
      CodeActions["blame"]["answer"],
      "ref" | "commits" | "provenance_truncated"
    > & {
      commits: Record<string, CodeEngineCommit>;
    }
  >(call, "blame", { commit: oid, path, ranges: rangesParam(p) });
  const joined = joinBlame(call, out.commits);
  return {
    ...out,
    ref,
    commits: joined.commits,
    ...(joined.truncated ? { provenance_truncated: true as const } : {}),
  };
}

async function highlight(call: CodeCall, p: Params): Answer<"highlight"> {
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  const path = optString(p, "path") ?? "";
  const h = await engine<
    Omit<CodeActions["highlight"]["answer"], "ref" | "commit">
  >(call, "highlight", { commit: oid, path });
  return { ref, commit: oid, ...h };
}

/**
 * Most entries `contents` lists of a directory: GitHub's documented limit for the contents API.
 * Each is about 880 bytes of REST's JSON with its URLs; past it the answer says `truncated`.
 */
const CONTENTS_DIR_MAX = 1000;

/** What `path` holds at `ref`: a directory's first CONTENTS_DIR_MAX entries, a file, a submodule. */
/** The most paths one `blobs` read asks for: the engine's MAX_BLOBS (code.rs). */
const MAX_BLOB_PATHS = 100;

/**
 * Several files' text at a ref (`commit`), in one engine call (code.rs blobs): each path's blob id (null: no
 * file there) and its text (null past the engine's per-file or total cap). For a write that rewrites
 * files against what it read (mcp's commit_files `replace`).
 */
async function blobs(call: CodeCall, p: Params): Answer<"blobs"> {
  // `commit` as a surface names it: a branch, a tag, HEAD or an oid.
  const { oid } = await resolve(call, optString(p, "commit"));
  const v = p.paths;
  if (
    !Array.isArray(v) ||
    v.length === 0 ||
    v.length > MAX_BLOB_PATHS ||
    !v.every((x): x is string => typeof x === "string" && x !== "")
  )
    return fail(400, `paths must be 1 to ${String(MAX_BLOB_PATHS)} file paths`);
  return engine<CodeActions["blobs"]["answer"]>(call, "blobs", {
    commit: oid,
    paths: [...new Set(v)],
  });
}

async function contents(call: CodeCall, p: Params): Answer<"contents"> {
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  const out = await engine<CodeContents>(call, "contents", {
    commit: oid,
    path: optString(p, "path") ?? "",
    limit: intParam(p, "limit", CONTENTS_DIR_MAX, CONTENTS_DIR_MAX),
  });
  return { ...out, ref, commit: oid };
}

/**
 * A tree by its id, or the tree of the commit a ref names, as GitHub's git/trees body. The engine
 * stops at GitHub's own limits (100,000 entries, 7,000,000 bytes of them) and says `truncated`, so
 * the answer is at most about 7 MB however large the tree.
 */
async function gitTree(call: CodeCall, p: Params): Answer<"gitTree"> {
  const sha = needString(p, "sha");
  const oid = HEX40.test(sha) ? sha : (await resolve(call, sha)).oid;
  if (HEX40.test(sha)) byId(call, sha);
  return engine<CodeGitTree>(call, "object", {
    oid,
    kind: "tree",
    recursive: optBool(p, "recursive"),
    api: needString(p, "api"),
  });
}

/**
 * An annotated tag object by its id (the gateway's git/tags/:sha): 404 for anything but 40 hex, and
 * for an object that isn't a tag. One engine call for one oid (tags.rs), cached by it like any read.
 */
async function gitTag(call: CodeCall, p: Params): Answer<"gitTag"> {
  const sha = needString(p, "sha");
  if (!HEX40.test(sha)) return fail(404, "Not Found");
  byId(call, sha);
  const [tag = null] = await engine<(CodeTagObject | null)[]>(call, "tags", {
    oids: [sha],
  });
  if (tag === null) return fail(404, "Not Found");
  return tag;
}

async function readme(call: CodeCall, p: Params): Answer<"readme"> {
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  const links = linksParam(p);
  const file = p.file;
  const out = await engine<
    Omit<CodeActions["readme"]["answer"], "ref" | "commit">
  >(call, "readme", {
    commit: oid,
    path: optString(p, "path") ?? "",
    // The gateway always asked for the file's own README (file: true); a caller may say false.
    file: file === undefined || file === null ? true : optBool(p, "file"),
    ...(links !== undefined ? { links } : {}),
  });
  return { ref, commit: oid, ...out };
}

/** Markdown bodies to HTML: the references the caller found, under this repository's name. */
async function markdown(call: CodeCall, p: Params): Answer<"markdown"> {
  const docs = p.docs;
  if (!Array.isArray(docs) || !docs.every((d) => typeof d === "string"))
    return fail(400, "docs must be strings");
  const shas = p.shas;
  if (shas !== undefined && shas !== null)
    if (!Array.isArray(shas) || !shas.every((s) => typeof s === "string"))
      return fail(400, "shas must be strings");
  const refs = p.refs;
  if (
    refs !== undefined &&
    refs !== null &&
    (typeof refs !== "object" || Array.isArray(refs))
  )
    return fail(400, "refs must be an object");
  const given: Readonly<Record<string, unknown>> =
    refs === undefined || refs === null ? {} : { ...refs };
  // The engine finds each commit a reference names by its prefix, among everything stored: one
  // nothing reaches links nowhere, as one never pushed.
  const readable =
    shas === undefined || shas === null || shas.length === 0
      ? undefined
      : readableFor(call.context, [], true);
  return engine<CodeActions["markdown"]["answer"]>(call, "markdown", {
    ...(readable === undefined ? {} : { readable }),
    docs,
    shas: shas ?? [],
    refs: {
      issues: given.issues ?? {},
      accounts: given.accounts ?? {},
      full: `${call.repo.owner}/${call.repo.name}`,
    },
  });
}

/** The engine's page of branches or tags, before the Repo DO adds protection and the default. */
interface EngineBranches {
  total: number;
  branches: Omit<CodeBranches["branches"][number], "protected">[];
}

/**
 * A page of branches: the default first, then the most recently committed, with ahead and behind
 * against the default branch (or `base`), and whether protection covers each. `q` keeps only those
 * whose name contains it, ignoring case.
 */
async function branches(call: CodeCall, p: Params): Answer<"branches"> {
  const { sql } = call.context;
  const perPage = intParam(p, "perPage", 30, 100);
  const page = intParam(p, "page", 1, 100_000);
  const head = headRef(call.context) ?? null;
  const named = optString(p, "base");
  const base =
    named !== undefined && named !== ""
      ? (await resolve(call, named)).oid
      : head !== null
        ? (RefsSql.select(sql, head)?.oid ?? null)
        : null;
  const needle = optString(p, "q")?.trim() ?? "";
  const heads =
    needle !== ""
      ? RefsSql.selectContaining(sql, "refs/heads/", needle, MAX_TIPS + 1)
      : RefsSql.selectMany(sql, {
          prefix: "refs/heads/",
          after: "",
          limit: MAX_TIPS + 1,
        });
  const cut = heads.length > MAX_TIPS;
  // By name costs least; only past the cut does it matter which are kept.
  const kept =
    cut && needle === ""
      ? RefsSql.selectRecent(
          sql,
          "refs/heads/",
          head ?? "refs/heads/" + call.context.entity.defaultBranch,
          MAX_TIPS,
        )
      : heads.slice(0, MAX_TIPS);
  const out = await engine<EngineBranches>(call, "branches", {
    base,
    default: head,
    tips: kept.map((r) => [r.name, r.oid]),
    page,
    perPage,
  });
  const rules = ProtectionSql.list(sql).map((r) => r.pattern);
  return {
    default: head,
    total: cut && needle === "" ? RefsSql.count(sql).branches : out.total,
    ...(cut ? { listed: MAX_TIPS } : {}),
    page,
    perPage,
    branches: out.branches.map((x) => ({
      ...x,
      protected: matchesAny(x.name, rules),
    })),
  };
}

/** A page of tags, newest commit first: the branches action over refs/tags (peeled), no base. */
async function tags(call: CodeCall, p: Params): Answer<"tags"> {
  const perPage = intParam(p, "perPage", 30, 100);
  const page = intParam(p, "page", 1, 100_000);
  const all = RefsSql.selectMany(call.context.sql, {
    prefix: "refs/tags/",
    after: "",
    limit: MAX_TIPS + 1,
  });
  const cut = all.length > MAX_TIPS;
  const kept = cut
    ? RefsSql.selectRecent(call.context.sql, "refs/tags/", "", MAX_TIPS)
    : all;
  const out = await engine<EngineBranches>(call, "branches", {
    base: null,
    default: null,
    tips: kept.map((r) => [r.name, r.peeled ?? r.oid]),
    page,
    perPage,
  });
  return {
    default: null,
    total: cut ? RefsSql.count(call.context.sql).tags : out.total,
    ...(cut ? { listed: MAX_TIPS } : {}),
    page,
    perPage,
    branches: out.branches.map((x) => ({ ...x, protected: false })),
  };
}

/** A short name for archive prefixes and file names: branch or tag name, else 7 hex (the gateway's). */
function shortRef(ref: string, oid: string): string {
  const n = ref.replace(/^refs\/(heads|tags)\//, "");
  return (n === oid ? oid.slice(0, 7) : n).replace(/[^A-Za-z0-9._-]+/g, "-");
}

/**
 * An archive of `ref` (HEAD's branch when absent) as tar.gz or zip, its entries under
 * `<owner>-<name>-<ref>/` (`<name>-<ref>/` for an acceptance repository, whose pages name it bare),
 * the gateway's name, which web gives the file too. `head`: its size only.
 */
async function planArchive(call: CodeCall, p: Params): Promise<StreamPlanned> {
  const format = p.format;
  if (format !== "zip" && format !== "tar.gz")
    return fail(400, "format must be tar.gz or zip");
  const { ref, oid } = await resolve(call, optString(p, "ref"));
  const { owner, name } = call.repo;
  const handle = owner === "acceptance" ? name : `${owner}-${name}`;
  const params: Engine.Params = checked(call, {
    commit: oid,
    format,
    prefix: `${handle}-${shortRef(ref, oid)}/`,
    ...(optBool(p, "head") ? { head: true } : {}),
  });
  const granted = await codeGrant(call.context, call.forId, "code", call.pull, [
    oid,
  ]);
  return {
    ok: true,
    plan: { ...granted, action: "archive", params },
    ref,
    cache: null,
  };
}

/** GitHub's caps on a pull request as text: past either, 406 and the files API instead. */
const TEXT_MAX_FILES = 300;
const TEXT_MAX_BYTES = 3 << 20;

/**
 * A pull request as text (GET /pulls/:n with GitHub's diff or patch media type): the engine writes
 * merge-base..head as one `git diff`, or base..head as `git format-patch`, capped here at
 * TEXT_MAX_FILES files and TEXT_MAX_BYTES bytes, so no caller can widen them; past either the
 * engine answers 406 with the counts it saw, which RepoService passes on. Never cached: the base
 * tip it reads moves.
 */
async function planRawdiff(call: CodeCall, p: Params): Promise<StreamPlanned> {
  const format = p.format;
  if (format !== "diff" && format !== "patch")
    return fail(400, "format must be diff or patch");
  const sides = pullSides(call);
  const granted = await codeGrant(call.context, call.forId, "code", call.pull, [
    sides.base.oid,
    sides.head.oid,
  ]);
  return {
    ok: true,
    plan: {
      ...granted,
      action: "rawdiff",
      params: {
        base: sides.base.oid,
        head: sides.head.oid,
        format,
        maxFiles: TEXT_MAX_FILES,
        maxBytes: TEXT_MAX_BYTES,
      },
    },
    ref: sides.head.ref,
    cache: null,
  };
}

/**
 * A streamed action's plan: the engine's call for RepoService to make, under a code grant. An
 * archive is built and stored by the engine, which streams it (EngineDomain's archive). A blob
 * is read at `ref` (HEAD's branch when absent) by path; `head` caps the bytes that cross.
 */
/**
 * A blob by its id (git/blobs): the engine's `object`, raw or as base64 text, 413 past 100 MB. Any
 * object in this repository's packs, as main's git/blobs read it; contents:read covers the whole
 * repository (path grants narrow writes only).
 */
async function planObject(call: CodeCall, p: Params): Promise<StreamPlanned> {
  if (p.path !== undefined || p.ref !== undefined || p.head !== undefined)
    return fail(400, "a blob by oid takes no ref, path or head");
  const oid = needString(p, "oid");
  if (!HEX40.test(oid)) return fail(404, "blob not found");
  byId(call, oid);
  const encoding = optString(p, "encoding");
  if (encoding !== undefined && encoding !== "base64")
    return fail(400, "encoding must be base64");
  const granted = await codeGrant(call.context, call.forId, "code", call.pull);
  return {
    ok: true,
    plan: {
      ...granted,
      action: "object",
      params: checked(call, {
        oid,
        kind: "blob",
        ...(encoding !== undefined ? { encoding } : {}),
      }),
    },
    ref: null,
    cache: {
      repoId: call.context.entity.repoId,
      epoch: PacksSql.selectCacheEpoch(call.context.sql),
    },
  };
}

async function planStream(
  read: CodeCall,
  action: StreamAction,
  p: Params,
): Promise<StreamPlanned> {
  const call: CodeCall = { ...read, named: new Set() };
  try {
    if (action === "archive") return await planArchive(call, p);
    if (action === "rawdiff") return await planRawdiff(call, p);
    if (p.oid !== undefined && p.oid !== null) return await planObject(call, p);
    const { ref, oid } = await resolve(call, optString(p, "ref"));
    const head = p.head;
    const params: Engine.Params = checked(call, {
      commit: oid,
      path: needString(p, "path"),
      ...(head !== undefined && head !== null
        ? { head: intParam(p, "head", 0, Number.MAX_SAFE_INTEGER) }
        : {}),
    });
    const granted = await codeGrant(
      call.context,
      call.forId,
      "code",
      call.pull,
      [oid],
    );
    return {
      ok: true,
      plan: { ...granted, action, params },
      ref,
      // A blob's bytes are a function of its params, as a JSON read's answer is (code-cache.ts).
      cache: {
        repoId: call.context.entity.repoId,
        epoch: PacksSql.selectCacheEpoch(call.context.sql),
      },
    };
  } catch (error) {
    const failed = failureOf(error);
    if (failed === undefined) throw error;
    return failed;
  }
}

export type { CodeCall };
export { MAX_TIPS, codeGrant, grantWith, planStream, readAction };
