// POST /commits: file edits on a branch made into one commit, by githost for the caller (ported from
// the gateway's Repo.commitFiles). The caller is the commit's author, committer and pusher. It is
// judged as a push of that commit: can()'s contents:write on the branch (its ref scope and
// protection), and the caller's path grants on the edited paths, which are known whole here, so no
// engine call reads them.
//
// One try:
// 1. the directories on the edited paths at the tip, from the engine (`dirs`);
// 2. commit.wasm builds the commit (each edit's `base` checked against the file there: 409 when it
//    changed since the caller read it);
// 3. the engine stores its pack (putPack);
// 4. one transaction: the branch still at that tip, RefsOps.apply (the one door), the pack, the
//    refs.pushed event.
// Commits to one branch take turns (inTurn): each builds on the tip the one before it left, so
// commits to different files all land however many arrive at once, and none waits on a call. A git
// push that lands during a try still moves the tip: the pack is garbage and the commit is built again
// on the new tip, where the bases decide whether it may go, while TRY_CALLS allows. The payer's Tenant
// reserves the content's bytes once, held as a receive, so a crash mid-try releases it and leaves
// the pack garbage (packs/receive-expire).
//
// Push hooks judge each try's commit as a push of it would be (PushHooksWrite.judgeWrite, main's
// pushhooks/write.ts), after its pack is stored and before the transaction: a refusal is a 422 with
// the hooks' lines, the pack garbage and the reserve released; the verdict's runs and any
// registration it makes land in the transaction (commitWrite), which a registration changed since
// rolls back (409). The edited paths are known whole, so nothing is read when no hook could match.
//
// Subrequests, a fixed bound: can() 1, the Tenant's reserve 1, the directory's login 1 when the seal
// has none, and the tries' ≤ TRY_CALLS (10): each the engine's dirs 1, putPack 1, and the hooks' ≤ 3
// (judgeWrite: the engine's push-hooks 1, the leaf's /register 1 and /push 1), none when nothing could
// match. So commitFiles makes ≤ 12 (COMMIT_CALLS), and with can() a route ≤ 13; a commit id in `from` is
// looked for first, the engine's reach 1. POST /commits on the default branch then reads the commit
// into the record before it answers (RecordOps.settle: ≤ 3), so that route makes ≤ 16.
//
// Not here yet, plainly: a tree mirror (each try reads its directories from the engine).
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodeActions } from "@githost/engine/contract";
import { JOB_USER, MODS_USER } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as RecordEvent from "../events/record.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { visibleAmong } from "../packs/readable-ops.ts";
import { reachOf } from "../objects/objects-own.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { isRefName, ZERO_OID } from "../refs/refs.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { authorOf } from "../repo/acting.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { REQUEST_GRANT_MS } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import { Committer, type Row } from "./commit-wasm.ts";
import * as Leaked from "../repo/leaked.ts";
import * as Commits from "./commits.ts";
import { overLimit } from "../repo/over-limit.ts";

/** A try's calls: the engine's dirs and putPack, and with push hooks that could match, judging's 3. */
const TRY_PLAIN = 2;
const TRY_JUDGED = 5;
/**
 * The calls a commit's tries make between them before it gives up on a branch that keeps moving under
 * it: three tries, or two once push hooks judge them.
 */
const TRY_CALLS = 2 * TRY_JUDGED;
/**
 * commitFiles' most subrequests: the Tenant's reserve, the caller's login, and its tries. One more
 * for a commit id in `from`.
 */
const COMMIT_CALLS = 2 + TRY_CALLS;
/** A `few` request's tries: two, or one once push hooks judge it. */
const FEW_TRY_CALLS = TRY_JUDGED + TRY_PLAIN;
/** Its most subrequests, for a caller that knows its login: the Tenant's reserve and its tries. */
const FEW_CALLS = 1 + FEW_TRY_CALLS;
/** The engine's `dirs` answers at most this many directories (crates/engine mirror.rs MAX_DIRS). */
const MAX_DIRS = 64;
const OID = /^[0-9a-f]{40}$/;

let committer: Committer | undefined;

/**
 * Commits waiting their turn on one branch at most, beside the one under way: past them the branch
 * is busier than turns keep up with, and the caller is told to try again.
 */
const MAX_WAITING = 32;

/** Each branch's last turn, by repository and ref, and how many wait on it: this isolate's. */
const turns = new Map<string, { last: Promise<void>; waiting: number }>();

/**
 * `run` once the commits to `ref` before it have ended, so each reads the tip the last one left. In
 * memory: a Domain is one instance, and its turns end with it. Waiting makes no call.
 */
async function inTurn<T>(
  repoId: number,
  ref: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = String(repoId) + " " + ref;
  const before = turns.get(key);
  if (before !== undefined && before.waiting >= MAX_WAITING)
    fail(
      409,
      "conflict",
      "too many commits to " + ref + " are waiting their turn; try again",
    );
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  const turn = {
    last: (before?.last ?? Promise.resolve()).then(() => ended),
    waiting: (before?.waiting ?? 0) + 1,
  };
  turns.set(key, turn);
  try {
    await before?.last;
    const now = turns.get(key);
    if (now !== undefined) now.waiting -= 1;
    return await run();
  } finally {
    end();
    if (turns.get(key) === turn) turns.delete(key);
  }
}

/**
 * What a server-side commit changes, as a ref update says it (Refs.Changed): every edited path,
 * sorted, each with its blob before and after (the commit's `changed`), so readers compare files as
 * they do a push's.
 */
function changedOf(
  edits: readonly (readonly [path: string, before: string, after: string])[],
): Refs.Changed {
  const sorted = edits.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    paths: sorted.map(([path]) => path),
    reverted: [],
    oids: sorted.map(([, before, after]) => [before, after] as const),
    truncated: false,
  };
}

/** How one try's transaction ended. */
type TryEnd =
  | { readonly end: "committed"; readonly committed: Commits.Committed }
  | { readonly end: "moved" }
  | { readonly end: "expired" }
  | { readonly end: "staged" }
  | { readonly end: "refused"; readonly reason: string };

/** The entries, summed over every directory a commit rewrites, that one commit here may hold. */
const MAX_DIR_ROWS = 20_000;

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** The directories on `paths`, the root ("") first: what a commit rewrites. */
function dirsOn(paths: readonly string[]): string[] {
  const out = new Set<string>([""]);
  for (const p of paths) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++)
      out.add(parts.slice(0, i).join("/"));
  }
  return [...out];
}

/** A path as git stores it: relative, no empty, `.` or `..` segment, no NUL, not under `.git`. */
function validPath(path: string): boolean {
  if (path === "" || path.length > 4096 || path.includes("\0")) return false;
  const parts = path.split("/");
  return parts.every(
    (s) => s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git",
  );
}

/** The most bytes a file's or a folder's name has on the file systems people check out to. */
const MAX_NAME_BYTES = 255;

const enc = new TextEncoder();

/**
 * Whether every name in `path` fits the file system it's checked out to. Git takes a longer one, and
 * then every clone of the repository fails to check out.
 */
const namesFit = (path: string): boolean =>
  path.split("/").every((s) => enc.encode(s).length <= MAX_NAME_BYTES);

/** The request's own checks, before anything is read or called. */
function checkRequest(req: Commits.Request): string {
  const ref = "refs/heads/" + req.branch;
  if (!isRefName(ref))
    fail(422, "validation", "branch: " + req.branch + " isn't a branch name");
  if (req.edits.length === 0) fail(422, "validation", "edits: none given");
  if (req.edits.length > Commits.MAX_EDITS)
    fail(
      422,
      "validation",
      "at most " +
        String(Commits.MAX_EDITS) +
        " files per commit; push larger changes with git",
    );
  const seen = new Set<string>();
  for (const e of req.edits) {
    if (!validPath(e.path))
      fail(
        422,
        "validation",
        "edits: " + JSON.stringify(e.path) + " isn't a file path",
      );
    // One that's there already can still be deleted, or moved to a shorter name.
    if ((e.content !== null || e.staged !== undefined) && !namesFit(e.path))
      fail(
        422,
        "validation",
        "edits: a file's or folder's name is at most " +
          String(MAX_NAME_BYTES) +
          " bytes, or a clone can't check it out: " +
          JSON.stringify(e.path.slice(0, 80) + "…"),
      );
    if (seen.has(e.path))
      fail(422, "validation", "edits: " + e.path + " is edited twice");
    seen.add(e.path);
  }
  const bytes = req.edits.reduce((n, e) => n + (e.content?.length ?? 0), 0);
  if (bytes > Commits.MAX_BYTES)
    fail(
      413,
      "validation",
      "at most " +
        String(Commits.MAX_BYTES) +
        " bytes of content per commit; push larger changes with git",
    );
  if (dirsOn(req.edits.map((e) => e.path)).length > MAX_DIRS)
    fail(
      422,
      "validation",
      "a commit here touches at most " +
        String(MAX_DIRS) +
        " directories; push larger changes with git",
    );
  return ref;
}

/**
 * The commit's parent at `tip`, or a refusal: a new branch starts at `from` (a branch or a commit),
 * only while it doesn't exist; without `from`, a missing branch is only the first commit of an
 * empty repository. Without every edit's base, the tip must be the one the caller read. `limited`:
 * the caller may only change some folders, so a commit id in `from` must have been a tip here. Any other
 * commit could hold changes outside them that no one could make (a refs/for proposal's), and the new
 * branch would carry them.
 */
function parentAt(
  sql: SqlStorage,
  req: Commits.Request,
  ref: string,
  tip: Repo.Oid | null,
  limited: boolean,
): Repo.Oid | null {
  if (req.from !== undefined) {
    if (tip !== null)
      fail(
        422,
        "validation",
        req.branch + " exists: commit to it, or name a new branch",
      );
    if (OID.test(req.from)) {
      const from = RefsSql.wasTip(sql, req.from);
      if (limited && !from.ok)
        fail(
          403,
          "forbidden",
          "from: " +
            from.why +
            " Your writes are limited to some paths, so start at a branch, or a commit that was one's tip",
        );
      return req.from;
    }
    const at = RefsSql.select(sql, "refs/heads/" + req.from)?.oid;
    if (at === undefined) fail(404, "not-found", "from: no branch " + req.from);
    return at;
  }
  if (tip === null) {
    const empty =
      RefsSql.selectMany(sql, { prefix: "refs/", after: "", limit: 1 })
        .length === 0;
    if ((req.expect ?? null) !== null || !empty)
      fail(
        404,
        "not-found",
        "no branch " +
          req.branch +
          ": start it with from (a branch or commit to start at)",
      );
    return null;
  }
  const based = req.edits.every((e) => e.base !== undefined);
  if (!based && req.expect !== tip)
    fail(409, "conflict", ref + " has moved to " + tip + "; read it again");
  return tip;
}

/**
 * Whether the edits would change nothing on the tip whose `dirs` are in hand, every file already as
 * asked though its base is stale: the commit built on the files as they are writes no row that
 * isn't there already. Its tree and blobs then, or null. CPU only (the committer), no call.
 */
function alreadyThere(
  req: Commits.Request,
  staged: ReadonlyMap<string, PacksSql.Staged>,
  tip: Repo.Oid,
  conflicts: readonly Commits.Conflict[],
  dirs: Record<string, Row[]>,
  who: { name: string; email: string; time: number },
): { tree: Repo.Oid; blobs: Record<string, Repo.Oid> } | null {
  if (committer === undefined) return null;
  const now = new Map(conflicts.map((c) => [c.path, c.blob]));
  const rebuilt = committer.files(
    {
      parent: tip,
      dirs,
      edits: req.edits.map((e) => ({
        path: e.path,
        ...(e.mode !== undefined ? { mode: e.mode } : {}),
        base: now.has(e.path) ? (now.get(e.path) ?? null) : (e.base ?? null),
        ...stagedBlob(staged, e),
      })),
      author: who,
      committer: who,
      message: req.message,
    },
    req.edits.map((e) => e.content),
  );
  if (!("out" in rebuilt) || rebuilt.out.removes.length > 0) return null;
  const held = (dir: string, name: string, mode: number, oid: string) =>
    (dirs[dir] ?? []).some(
      (r) => r[0] === name && r[1] === mode && r[2] === oid,
    );
  if (!rebuilt.out.upserts.every(([d, n, m, o]) => held(d, n, m, o)))
    return null;
  return {
    tree: rebuilt.out.tree,
    blobs: Object.fromEntries(rebuilt.out.blobs),
  };
}

/** A git identity: the login, and the host's noreply address with the account's id. */
function identityOf(
  login: string,
  id: Repo.AccountId,
  origin: string,
  now: number,
): { name: string; email: string; time: number } {
  let host = "localhost";
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    // An origin that isn't a URL: the noreply host stays localhost.
  }
  return {
    name: login,
    email: String(id) + "+" + login.replace(/\//g, ".") + "@noreply." + host,
    time: Math.floor(now / 1000),
  };
}

/**
 * Where a commit lands other than a branch: a proposal's head (a refs/for pull request's), which no
 * ref holds. `ref` names it in messages; `head` reads its tip in the commit's transaction; `land`
 * moves it there to `commit`, as another refs/for push would (git-propose.ts). Neither push hooks
 * nor path grants judge it: they're a branch's, and a refs/for push skips them too.
 */
interface Onto {
  readonly ref: string;
  readonly head: (sql: SqlStorage) => Repo.Oid | null;
  readonly land: (commit: Repo.Oid, at: number) => void;
}

/**
 * Make `req` into one commit on its branch as the caller `answer` names (can()'s contents:write on
 * the branch), or with `onto` on a proposal's head instead (req.branch then names only its base).
 * 201's body, or an HttpError: 422 the request, 404 no such branch, 409 a stale tip or base (the
 * message names the files), 403 path grants or the payer's plan.
 */
/**
 * The caller's path grants allow writing each of `paths`, or a 403 saying which they don't. Asked by
 * commitFiles, and earlier by a write that checks anything else first, so that one with no right to
 * write there hears only that, never the state of what's there.
 */
function requirePaths(answer: CanAnswer, paths: readonly string[]): void {
  const checked = answer.paths.check([...paths], true);
  if (!checked.ok)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: checked.reason,
      code: checked.code ?? "path_limit",
      accepted: checked.accepted,
    });
}

async function commitFiles(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  req: Commits.Request,
  onto: Onto | null = null,
): Promise<Commits.Committed> {
  const { context } = access;
  const { sql } = context;
  const branchRef = checkRequest(req);
  // Secret scanning, over the request's own bytes before anything is read or reserved: githost's own tokens
  // in the message or a file refuse the commit, and their holders' Accounts end them (repo/leaked.ts: on a
  // refusal 2 subrequests, and nothing else is called).
  const leaked = await Leaked.inFiles(req.message, req.edits);
  if (leaked !== null) throw await Leaked.refusal(access, leaked, "a commit");
  const ref = onto === null ? branchRef : onto.ref;
  const tipNow = (): Repo.Oid | null =>
    onto === null ? (RefsSql.select(sql, ref)?.oid ?? null) : onto.head(sql);
  if (onto === null)
    requirePaths(
      answer,
      req.edits.map((e) => e.path),
    );
  // A CI job's token commits as github-actions[bot], and a repository's mods as their own bot: the
  // authors that are no account (acting.ts).
  const actor = authorOf(answer);
  const id = answer.subject.accountId;
  const bot = answer.subject.kind === "mods" ? MODS_USER : JOB_USER;
  const login =
    id === null
      ? bot.login
      : (answer.subject.login ??
        (await context.ports.directory.logins([id])).get(id) ??
        fail(403, "forbidden", "a commit needs an account with a login"));

  // A commit id in `from` must be this repository's own, as a ref written over the API's must.
  if (
    req.from !== undefined &&
    OID.test(req.from) &&
    (await reachOf(context, id, req.from))?.kind !== "commit"
  )
    fail(422, "validation", "from: no commit " + req.from + " here");

  const repo = context.entity;
  // Files uploaded from a page before this commit: the caller's own, stored, and not yet expired.
  const stagedIds = req.edits.flatMap((e) =>
    e.staged === undefined ? [] : [e.staged],
  );
  const staged =
    stagedIds.length === 0
      ? new Map<string, PacksSql.Staged>()
      : PacksSql.selectStaged(
          sql,
          stagedIds,
          id ??
            fail(422, "validation", "staged: a file is staged for an account"),
          Date.now(),
        );
  if (staged.size !== new Set(stagedIds).size) throw stagedGone();
  const bytes = req.edits.reduce((n, e) => n + (e.content?.length ?? 0), 0);
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes,
    use: "push",
  });
  if (!held.ok) throw overLimit(held);
  const { reservationId } = held;
  const made = (committer ??= new Committer());

  let receive: PacksSql.Receive | undefined;
  try {
    return await inTurn(repo.repoId, ref, () => tries());
  } catch (error) {
    release(context, receive, reservationId);
    throw error;
  }

  async function tries(): Promise<Commits.Committed> {
    // Another try only while one that's judged would still fit: hooks can be added between tries.
    const most = req.few === true ? FEW_TRY_CALLS : TRY_CALLS;
    for (let calls = 0; calls + TRY_JUDGED <= most;) {
      const tip = tipNow();
      const parent = parentAt(
        sql,
        req,
        ref,
        tip,
        onto === null && answer.paths.limited,
      );
      const dirs: Record<string, Row[]> = {};
      if (parent !== null) {
        // Contents are capped at MAX_BYTES, but the trees rewritten are not: up to 64 directories
        // (the engine's MAX_DIRS), each as wide as the repository makes it. The engine's dirs
        // answer is what bounds them, and with them the pack.
        const r = await context.ports.engine.code<
          CodeActions["dirs"]["answer"]
        >(await codeGrant(context, id), "dirs", {
          commit: parent,
          dirs: dirsOn(req.edits.map((e) => e.path)),
        });
        if (!r.ok)
          fail(
            r.status === 404 && req.from !== undefined ? 422 : 503,
            r.status === 404 ? "validation" : "unavailable",
            (req.from !== undefined ? "from: " : "engine: ") + r.message,
          );
        let width = 0;
        for (const [d, rows] of Object.entries(r.value.dirs))
          if (rows !== null) {
            width += rows.length;
            dirs[d] = rows;
          }
        // The trees the commit rewrites, held and rebuilt here: refused past MAX_DIR_ROWS entries.
        if (width > MAX_DIR_ROWS)
          fail(
            422,
            "validation",
            "the directories this commit changes hold " +
              String(width) +
              " entries, over " +
              String(MAX_DIR_ROWS) +
              ": commit with git instead",
          );
      }
      const now = Date.now();
      const who = identityOf(
        login,
        id ?? bot.id,
        context.env.PUBLIC_ORIGIN,
        now,
      );
      const built = made.files(
        {
          parent,
          dirs,
          edits: req.edits.map((e) => ({
            path: e.path,
            ...(e.mode !== undefined ? { mode: e.mode } : {}),
            ...(e.base !== undefined ? { base: e.base } : {}),
            ...stagedBlob(staged, e),
          })),
          author: who,
          committer: who,
          message: req.message,
        },
        req.edits.map((e) => e.content),
      );
      // Typed apart from a moved tip or a lost race (`conflict`): `gone` when none of the files is
      // there now (a delete of a missing file is a 404 to GitHub's contents API), `changed` when
      // any has a blob other than its base.
      if ("conflicts" in built) {
        // Every file is already as asked (a retry of a commit that was made, its answer lost): its
        // tip is the answer, and nothing is written. Read from the dirs already in hand.
        const there =
          tip === null
            ? null
            : alreadyThere(req, staged, tip, built.conflicts, dirs, who);
        if (tip !== null && there !== null) {
          release(context, receive, reservationId);
          return {
            commit: tip,
            tree: there.tree,
            old: tip,
            blobs: there.blobs,
            already: true,
          };
        }
        const named = built.conflicts.map((c) => c.path).join(", ");
        if (built.conflicts.every((c) => c.blob === null))
          fail(409, "gone", "no file there now: " + named);
        fail(409, "changed", "changed since you read it: " + named);
      }
      if ("refused" in built) fail(422, "validation", built.refused);
      const { out, pack, index } = built;
      const key =
        storageKey(repo.repoId) +
        "/" +
        String(now) +
        "-" +
        crypto.randomUUID() +
        ".pack";
      // The key is held before the pack is stored: a crash after the put leaves it garbage, and
      // the reservation released, when the receive expires.
      receive = hold(context, receive, reservationId, key, now);
      await context.ports.engine.putPack(
        await codeGrant(context, id, "push"),
        key,
        pack,
        index,
      );
      // Judged as a push of this commit would be: the caller's role, and the
      // paths whole.
      const judged =
        onto !== null
          ? null
          : await PushHooksWrite.judgeWrite(access, {
              ref,
              old: tip ?? ZERO_OID,
              new: out.commit,
              admin: answer.role === "admin",
              paths: req.edits.map((e) => e.path),
              pack: key,
            });
      if (judged !== null && "refused" in judged)
        fail(422, "hooks", judged.refused);
      calls +=
        judged === null || judged.verdict === null ? TRY_PLAIN : TRY_JUDGED;
      const live = receive;
      const done = context.storage.transactionSync((): TryEnd => {
        const at = Date.now();
        if (tipNow() !== tip) {
          // Lost the race to a push: this pack goes; the next try holds its own key.
          PacksSql.insertGarbage(sql, key, "branch moved", at);
          return { end: "moved" };
        }
        // The staged files' receives, still there: one expired since is uploaded again.
        if (
          staged.size > 0 &&
          PacksSql.selectStaged(sql, [...staged.keys()], id ?? 0, at).size !==
            staged.size
        )
          return { end: "staged" };
        const taken = PacksSql.takeReceive(sql, live.id);
        if (taken === undefined) return { end: "expired" };
        if (onto !== null) {
          PacksSql.insert(
            sql,
            {
              key,
              objects: out.objects,
              bytes: out.pack_bytes,
              agent: login,
              cut: null,
              merged: null,
            },
            // commit.wasm makes it from the files and the trees above them alone: nobody has
            // looked for its blobs and trees in the listed packs (a file put back as it was).
            PacksSql.UNCOUNTED,
            at,
          );
          JobsOps.noteInsert(sql, at);
          PacksActor.enqueueSettle(context, taken, out.pack_bytes);
          recordStaged(context, staged, login, at);
          onto.land(out.commit, at);
          return {
            end: "committed",
            committed: {
              commit: out.commit,
              tree: out.tree,
              old: tip,
              blobs: Object.fromEntries(out.blobs),
            },
          };
        }
        const under =
          req.noCode === true && tip !== null
            ? (ProvenanceSql.standsFor(sql, tip) ?? { oid: tip, since: 0 })
            : undefined;
        const write: Refs.Write = {
          // githost commits an issue's file for someone who can't push here, as what they are here.
          act: {
            ...answer.act,
            login,
            ...(req.role === undefined ? {} : { role: req.role }),
          },
          reason: "push",
          session: null,
          choosesDefault: RefsOps.mayChoose(answer),
          addsToHead: true,
          // Made from its files and its parent's trees alone: on a parent a clone may reach, it
          // reaches into no hidden pack.
          ...(parent === null || visibleAmong(context, [parent]).has(parent)
            ? { visibleOnly: true }
            : {}),
          ...(req.as === undefined ? {} : { as: req.as }),
          ...(under === undefined
            ? {}
            : { standsFor: { oid: under.oid, since: under.since + 1 } }),
        };
        const command: Refs.Command = {
          name: ref,
          old: tip ?? ZERO_OID,
          new: out.commit,
          forced: false,
          skipped: answer.skipped,
          // The edited paths, whole (≤ MAX_EDITS), each with its blob before and after, so a
          // watch hears an edit set back as nothing, as it does a push's (watches-ops facets).
          changed: changedOf(out.changed),
        };
        const [result] = RefsOps.apply(access, [command], write, at, true);
        if (result?.ok !== true) {
          PacksActor.expireReceive(context, taken, "ref refused", at);
          return {
            end: "refused",
            reason: result?.reason ?? ref + " moved; try again",
          };
        }
        // Who brought the commit in, as a push records it: what a decision made here, the history
        // and blame name its pusher by.
        ProvenanceSql.recordCommits(
          sql,
          [out.commit],
          write,
          RefsSql.lastLogSeq(sql),
          at,
          "push",
          ref,
        );
        PacksSql.insert(
          sql,
          {
            key,
            objects: out.objects,
            bytes: out.pack_bytes,
            agent: login,
            cut: null,
            merged: null,
          },
          // As above: nobody has counted it.
          PacksSql.UNCOUNTED,
          at,
        );
        JobsOps.noteInsert(sql, at);
        PacksActor.enqueueSettle(context, taken, out.pack_bytes);
        recordStaged(context, staged, login, at);
        if (judged !== null)
          PushHooksWrite.commitWrite(
            access,
            judged.verdict,
            {
              act: write.act,
              ref,
              old: tip ?? ZERO_OID,
              new: out.commit,
              pull: null,
            },
            at,
          );
        // As a push records it (git-receive): the one recorder, which feeds the payer's Tenant (the
        // push feed) and notify, not only the repository's own log. RefsOps.apply set pushed_at.
        RecordEvent.event(
          context,
          {
            type: "refs.pushed",
            actor,
            subject: { kind: "ref", id: ref },
            payload: {
              ref,
              old: tip ?? ZERO_OID,
              new: out.commit,
              forced: false,
              reason: "push",
              session: write.session,
              kind: Acts.kindOf(write.act),
              chain: [...write.act.chain],
              ...(req.as === undefined ? {} : { as: req.as }),
            },
          },
          at,
          { act: ActsSql.put(sql, write.act) },
        );
        // What a push of it would answer on its remote: lines (one page of rows, nothing written).
        const told = OverlapsOps.pushLines(context, [command], actor, at);
        return {
          end: "committed",
          committed: {
            commit: out.commit,
            tree: out.tree,
            old: tip,
            blobs: Object.fromEntries(out.blobs),
            ...(told.lines.length === 0 ? {} : { overlaps: told }),
          },
        };
      });
      if (done.end === "moved") continue;
      // The receive ended in the transaction (committed, refused or expired): nothing left to release.
      receive = undefined;
      if (done.end === "expired")
        fail(409, "conflict", "this commit took too long; try it again");
      if (done.end === "staged") throw stagedGone();
      if (done.end === "refused") fail(409, "conflict", done.reason);
      return done.committed;
    }
    return fail(
      409,
      "conflict",
      "other pushes to " +
        req.branch +
        " kept arriving first, so nothing was committed; try again",
    );
  }
}

/** An edit's staged blob, for commit.wasm: the tree names it, and the commit's pack holds no copy. */
function stagedBlob(
  staged: ReadonlyMap<string, PacksSql.Staged>,
  e: Commits.Edit,
): { blob?: string } {
  const s = e.staged === undefined ? undefined : staged.get(e.staged);
  return s === undefined ? {} : { blob: s.blob };
}

function stagedGone(): HttpError {
  return new HttpError({
    status: 409,
    type: "gone",
    message:
      "an uploaded file has expired or isn't yours: choose it again, then commit",
  });
}

/**
 * The staged files' packs, recorded as this commit's: their receives taken and their bytes settled.
 * In the commit's transaction, after selectStaged found each there.
 */
function recordStaged(
  context: Repo.Context,
  staged: ReadonlyMap<string, PacksSql.Staged>,
  login: string,
  at: number,
): void {
  for (const s of staged.values()) {
    // Found just now in this transaction (selectStaged), so it's there: a second commit naming the
    // same upload finds it taken and is refused (409 gone) before it gets here.
    const taken = PacksSql.takeReceive(context.sql, s.id);
    if (taken === undefined) continue;
    PacksSql.insert(
      context.sql,
      {
        key: s.packKey,
        objects: 1,
        bytes: s.bytes,
        agent: login,
        cut: null,
        merged: null,
      },
      PacksSql.UNCOUNTED,
      at,
    );
    PacksActor.enqueueSettle(context, taken, s.bytes);
  }
}

/**
 * Hold `key` as this commit's receive, on the commit's one reservation: one live receive per
 * commit, so a try's earlier one (its pack already garbage) gives way, and its expiry finds nothing.
 */
function hold(
  context: Repo.Context,
  prior: PacksSql.Receive | undefined,
  reservation: string,
  key: string,
  now: number,
): PacksSql.Receive {
  const exp = now + REQUEST_GRANT_MS;
  const receive: PacksSql.Receive = {
    id: crypto.randomUUID(),
    packKey: key,
    reservation,
    exp,
    sealHash: null,
    startedAt: now,
  };
  context.storage.transactionSync(() => {
    if (prior !== undefined) PacksSql.takeReceive(context.sql, prior.id);
    PacksSql.insertReceive(context.sql, receive);
    QueueSql.enqueue<PacksActor.ReceiveExpireMessage>(
      context.sql,
      { type: "packs/receive-expire", id: receive.id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: exp },
    );
  });
  return receive;
}

/**
 * A refused or failed commit: its live receive ends (its pack, if stored, garbage; the reservation
 * released), or with none held yet the reservation is settled at 0.
 */
function release(
  context: Repo.Context,
  receive: PacksSql.Receive | undefined,
  reservation: string,
): void {
  const now = Date.now();
  context.storage.transactionSync(() => {
    const taken =
      receive === undefined
        ? undefined
        : PacksSql.takeReceive(context.sql, receive.id);
    if (taken !== undefined)
      PacksActor.expireReceive(context, taken, "commit refused", now);
    else if (receive === undefined)
      PacksActor.enqueueSettleOf(
        context.sql,
        "commit:" + reservation,
        reservation,
        0,
      );
  });
}

export type { Onto };
export {
  COMMIT_CALLS,
  FEW_CALLS,
  MAX_DIR_ROWS,
  commitFiles,
  dirsOn,
  hold,
  release,
  requirePaths,
};
