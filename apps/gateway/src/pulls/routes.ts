// GitHub v3 pull request endpoints, relative to a repository (docs/api/pulls.md "Pull requests").
// A pull request is the same row refs/for pushes open (the internal `reviews` table).
// Bounded: at most one state read, three engine calls and two Repo DO writes per request.
import { gitIdentity, noreplyHost } from "../accounts/git-identity";
import { withBodiesHtml } from "../bodies";
import { viewing } from "../push/presence";
import { provenanceJson } from "../provenance/shape";
import type { ProvRow } from "../provenance/store";
import { type RepoName, parseRepo, storageKey } from "../accounts/names";
import { authorize } from "../auth/authorize";
import { engineFetch } from "../budget";
import { repoStub } from "../env";
import { adopt } from "../forks/adopt";
import {
  type CollabCtx,
  type Route,
  body,
  fail,
  int,
  nullStr,
  oneOf,
  optStr,
  page,
  query,
  paging,
  part,
  reply,
  str,
  strList,
  unwrap,
  user,
  withHeaders,
} from "../issues/http";
import { collaborators, reactionRoutes } from "../issues/routes";
import { commentJson } from "../issues/shape";
import { parseReach, type ReachAsk } from "../issues/reach";
import type { IssuePatch } from "../issues/store";
import type { CollabOp } from "../repo";
import type { Blocker } from "./gate";
import {
  type Live,
  pullJson,
  queueEntryJson,
  reviewCommentJson,
  reviewJson,
  stored,
  threadJson,
} from "./shape";
import { queueParams } from "./protection";
import { commitPeople, type Person } from "./people";
import { viewer } from "./viewer";
import type { Owners } from "./owners";
import { changedPaths, mergePullNow } from "./merge";
import type { pullOverlaps } from "../overlap/store";
import type { LineComment, PullData } from "./store";
import { deletePacks } from "../packstore";
import type { EngineHooks } from "../pushhooks/types";
import { judgeWrite } from "../pushhooks/write";
import { ZERO_ID } from "../wire";

/**
 * Ours: a request's `reach` (issues/reach.ts), how each agent its texts mention hears it, with
 * whether the caller may ask `now` (they can write here). The store judges it for each text.
 * Absent when none was asked; a malformed one is a 422.
 */
function reachAsk(
  c: CollabCtx,
  v: Record<string, unknown>,
): ReachAsk | undefined {
  const asked = parseReach(v.reach);
  if (typeof asked === "string") return fail(422, asked);
  return Object.keys(asked).length === 0
    ? undefined
    : { asked, mayNow: c.can("contents:write") };
}

/** Most commits GET …/pulls/:n/commits lists (GitHub's: 250). */
export const PULL_COMMITS = 250;

const write = (c: CollabCtx, op: CollabOp) => c.stub.collab(c.actor, op);

/**
 * `head: "<owner>:<branch>"` (with `head_repo: "<owner>/<name>"` optionally naming the fork, else
 * the owner's repository of the base's name) → the fork and its branch, or null for this
 * repository's own branch.
 */
function forkHead(
  c: CollabCtx,
  spec: string,
  headRepo: unknown,
): { repo: RepoName; ref: string } | undefined {
  const base = parseRepo(c.repo)!;
  const colon = spec.indexOf(":");
  const ref = branch(colon > 0 ? spec.slice(colon + 1) : spec);
  // Missing, null and empty head_repo name no fork; then `owner:` in head may.
  const given =
    headRepo === undefined || headRepo === null
      ? ""
      : str(headRepo, "head_repo", 200);
  let full = given;
  if (given === "") {
    const owner = colon > 0 ? spec.slice(0, colon) : undefined;
    if (owner === undefined || owner.toLowerCase() === base.owner.toLowerCase())
      return undefined;
    full = `${owner}/${base.name}`;
  }
  const repo = parseRepo(full) ?? fail(422, `head_repo: no repository ${full}`);
  if (repo.full.toLowerCase() === base.full.toLowerCase()) return undefined;
  return { repo, ref };
}

/**
 * A pull request from a fork in the same network (pulls/forks.ts): the fork's branch objects are
 * adopted into this repository first. Fixed cost: authorize() on the fork (3), its pull source
 * (1), this repository's state (1), adopt (1), open (1), link in the fork (1), read back (1).
 */
async function openFromFork(
  c: CollabCtx,
  f: { repo: RepoName; ref: string },
  p: { title: string; body: string; target: string; draft: boolean },
) {
  const fa = await authorize(c.env, c.req, f.repo);
  if (fa.policy === null || !fa.can("contents:read").ok)
    return fail(422, `head: no repository ${f.repo.full} that you can read`);
  const key = storageKey(fa.policy.id);
  const fork = repoStub(c.env, f.repo.full);
  const src = await fork.pullSource(f.ref);
  const short = f.ref.replace(/^refs\/heads\//, "");
  const head = src.head;
  if (head === null)
    return fail(
      422,
      `head: ${f.repo.full} has no branch ${short}; push it first`,
    );
  const s = await c.stub.state();
  const tip =
    s.refs.find((r) => r.name === p.target)?.oid ??
    fail(422, `base: no branch ${p.target.replace(/^refs\/heads\//, "")}`);
  if (tip === head)
    fail(
      422,
      `No commits between ${p.target.replace(/^refs\/heads\//, "")} and ${f.repo.owner}:${short}`,
    );
  const a = await adopt(c.env, {
    target: c.key,
    targetPacks: s.packs,
    source: src.key ?? key,
    sourcePacks: src.packs,
    head,
    have: s.refs
      .filter((r) => !r.name.startsWith("refs/reviews/"))
      .map((r) => r.oid),
    agent: c.actor.name,
  });
  // The base links the fork's branch to the new pull and returns it: one call, not three.
  const { n, pull } = unwrap<{ n: number; pull: PullData }>(
    await c.stub.openForkPull(
      c.actor,
      {
        title: p.title,
        body: p.body,
        target: p.target,
        topic: "",
        headRef: f.ref,
        head,
        draft: p.draft,
        headRepo: f.repo.handle,
        headKey: src.key ?? key,
        association: c.association(),
      },
      src.network,
      a.pack,
      { fork: f.repo.full, base: c.repo, baseKey: c.key },
    ),
  );
  return reply(pullJson(c, pull), 201, { location: `${c.apiBase}/pulls/${n}` });
}
const ZERO = "0".repeat(40);

/** The caller, as the protection evaluator sees them. */
const who = (c: CollabCtx) => ({
  name: c.actor.name,
  admin: c.admin || c.can("members:admin"),
  teams: c.teamIds,
});

/** 405 with every blocker: GitHub's message, then githost's `merge_blockers` with their hints. */
function blocked(bs: Blocker[]): never {
  const first = bs[0];
  return fail(
    405,
    first === undefined
      ? "protected branch"
      : `protected branch: ${first.reason}: ${first.hint}`,
    { merge_blockers: bs },
  );
}

/**
 * The caller's path grants (and the hooks rule on the default branch) cover what pull request
 * `n` changes, or 403 with the reason: the merge queue's entry check (merging checks it in
 * pulls/merge.ts). Nothing to read unless the caller is path-limited or not an admin; then the
 * Repo DO's source 1 and, when the base needs it, the engine's changed paths 1.
 */
async function mayWritePaths(c: CollabCtx, n: number): Promise<void> {
  if (!c.paths.needed(true)) return;
  const src = await c.stub.mergeSource(n);
  if (src === null) return fail(404, "pull request not found");
  if (!c.paths.needed(src.toDefault)) return;
  const ch = await changedPaths(c.env, src.key, src.packs, src.tip, src.head);
  if (!ch.ok) return fail(ch.status, ch.message);
  const ok = c.paths.check(ch.paths, ch.complete, src.toDefault);
  if (!ok.ok) fail(ok.status, ok.reason);
}

async function pullOr404(c: CollabCtx, n: number): Promise<PullData> {
  return (await c.stub.pull(n)) ?? fail(404, "pull request not found");
}

async function engine<T>(
  c: CollabCtx,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await engineFetch(
    c.env,
    `${c.env.ENGINE_URL}/repos/${c.key}/${action}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...payload, packs }),
    },
  );
  const v = await res.json<
    T & { error?: string | undefined; reason?: string | undefined }
  >();
  if (res.status === 404) fail(404, v.error ?? "not found");
  if (res.status === 409) fail(409, v.reason ?? v.error ?? "conflict", v);
  // Past a walk's caps (a merge base too far back): the engine's clear answer, as compare's.
  if (res.status === 422) fail(422, v.error ?? "unprocessable", v);
  if (!res.ok) fail(502, `engine: ${v.error ?? res.status}`);
  return v;
}

/** GitHub's media types for a pull request as text: `application/vnd.github[.v3].diff` or `.patch`. */
function textFormat(req: Request): "diff" | "patch" | undefined {
  const m = /application\/vnd\.github(?:\.v3)?\.(diff|patch)\b/.exec(
    req.headers.get("accept") ?? "",
  );
  return m === null ? undefined : (m[1] as "diff" | "patch");
}

/** GitHub's caps on a pull request's diff: past them, 406 and the files API instead. */
const TEXT_MAX_FILES = 300;
const TEXT_MAX_BYTES = 3 << 20;

/**
 * GET pull with `Accept: …diff` or `…patch`: the engine writes the text (merge-base..head as one
 * `git diff`, or `git format-patch` per commit), capped at 300 files or 3 MB there (406 past
 * either, as GitHub does), and the body streams through: this Worker never holds it. 3 subrequests.
 */
async function pullText(
  c: CollabCtx,
  n: number,
  format: "diff" | "patch",
): Promise<Response> {
  const d = await pullOr404(c, n);
  const s = await c.stub.stateFor([d.pull.target]); // the target and packs only (Repo.stateFor)
  const tip =
    d.pull.state === "merged"
      ? d.pull.base
      : (s.refs.find((r) => r.name === d.pull.target)?.oid ?? null);
  const res = await engineFetch(
    c.env,
    `${c.env.ENGINE_URL}/repos/${c.key}/rawdiff`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        base: tip,
        head: d.pull.head,
        format,
        maxFiles: TEXT_MAX_FILES,
        maxBytes: TEXT_MAX_BYTES,
        packs: s.packs,
      }),
    },
  );
  if (res.status === 406) {
    const v = await res.json<{ files?: number | undefined }>();
    const files = (v.files ?? 0) > TEXT_MAX_FILES;
    fail(
      406,
      files
        ? `Sorry, the diff exceeded the maximum number of files (${TEXT_MAX_FILES}). Consider using 'List pull requests files' API or locally cloning the repository instead.`
        : `Sorry, the diff exceeded the maximum number of bytes (${TEXT_MAX_BYTES}). Consider using 'List pull requests files' API or locally cloning the repository instead.`,
      {
        errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }],
      },
    );
  }
  if (res.status === 422) {
    const v = await res.json<{ error?: string | undefined }>();
    fail(422, v.error ?? "unprocessable", v);
  }
  if (!res.ok) {
    await res.body?.cancel();
    fail(502, `engine: ${res.status}`);
  }
  return new Response(res.body, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

type Commit = {
  oid: string;
  parents: string[];
  author: { name: string; email: string; at: number };
  committer: { name: string; email: string; at: number };
  message: string;
  sessions?: string[];
};
/** The engine diff's sums (`stats`, `perPage: 0`): no files, whatever the pull request's size. */
type DiffStats = { totalFiles: number; additions: number; deletions: number };
/** `hl` (engine diff with hl, when a line is highlighted): per patch line `[[class, text], …]` or null, as compare's files[] carry it. */
type DiffFile = {
  path: string;
  oldPath: string | null;
  status: string;
  /** Null where the engine didn't read the file (past its size or the read budget). */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  patch: string | null;
  omitted?: "budget" | "large" | "binary" | "generated" | null;
  hl?: unknown[] | undefined;
};

type MethodState = {
  /** "unavailable": rebase only, past the engine's REBASE_LIMIT (merge and squash still answer). */
  state: "up-to-date" | "fast-forward" | "clean" | "conflict" | "unavailable";
  reason?: string | undefined;
  conflicts: string[];
  conflictCommit?: string | null;
};
type Mergeability = {
  merge: MethodState;
  squash: MethodState;
  rebase: MethodState;
};
/** The engine's mergeability answer when asked for code owners too. */
type WithOwners = Mergeability & { owners?: Owners | undefined };
/** Split the code owners off an engine answer (pulls/owners.ts). */
const ownersOf = ({
  owners,
  ...methods
}: WithOwners): { methods: Mergeability; owners: Owners | undefined } => ({
  methods,
  owners,
});

/**
 * Mergeability per method (merge, squash, rebase: one engine dry run for all three) and size
 * against the target's tip, computed now and remembered for the index. `mergeable` is GitHub's:
 * whether the default method (merge) applies cleanly; `rebaseable` the same for rebase.
 */
type View = NonNullable<Awaited<ReturnType<CollabCtx["stub"]["pullView"]>>>;
type Settled = {
  live: Live;
  pull: PullData;
  requested: View["requested"];
  version: string;
};

/**
 * From a fork: is it still there (by storage key)? If not, the pull request keeps its head as
 * "unknown repository" (pulls/forks.ts). 1 subrequest, 1 more the first time it's gone.
 */
async function forkCheck(
  c: CollabCtx,
  n: number,
  settled: Settled,
): Promise<Settled> {
  const gone = await forkGone(c, n, settled.pull);
  return gone === undefined ? settled : { ...settled, pull: gone };
}

/**
 * The pull as it now is if it comes from a fork that's gone (by storage key; marked gone here),
 * else undefined. 1 subrequest for a pull from a fork, 1 more the first time it's found gone.
 */
async function forkGone(
  c: CollabCtx,
  n: number,
  cur: PullData,
): Promise<PullData | undefined> {
  const p = cur.pull;
  if (p.headRepo === null || p.headKey === null || p.headGone !== null)
    return undefined;
  const rn = parseRepo(p.headRepo);
  const now =
    rn === undefined
      ? undefined
      : await repoStub(c.env, rn.full).storageKeyHere();
  if (now === p.headKey) return undefined;
  return (await c.stub.forkHeadGone(n, p.headKey)) ?? cur;
}

/** GET pull's body: the pull with its live state and what the viewer may do. */
function withViewer(
  c: CollabCtx,
  { live: l, pull: cur, requested: rq }: Settled,
) {
  const p = cur.pull;
  const v = viewer({
    login: c.actor.name,
    decide: (action, ref) => c.decide(action, ref),
    issue: {
      author: cur.issue.author,
      state: cur.issue.state,
      locked: cur.issue.locked === 1,
      pull: true,
      merged: p.state === "merged",
    },
    pull: {
      reviewState: p.state,
      target: p.target,
      headRef: p.headRef ?? undefined,
      blockers: l.blockers ?? [],
      ...(cur.queueRequired
        ? {
            queue: {
              draft: p.draft === 1,
              conflict: l.mergeable === false,
              entry: cur.queue,
              autoMergeBy: autoMergeBy(p.autoMerge),
            },
          }
        : {}),
    },
  });
  return { ...pullJson(c, cur, l, rq), viewer: v };
}

/** Who turned auto-merge on, from the row's JSON (pulls/automerge.ts AutoMerge), while it's on. */
const autoMergeBy = (json: string | null): string | undefined =>
  json === null ? undefined : (JSON.parse(json) as { by: string }).by;

async function live(c: CollabCtx, v: View): Promise<Settled> {
  const d = v.pull;
  const p = d.pull;
  if (p.state === "merged" || p.state === "closed")
    return {
      live: stored(d),
      pull: d,
      requested: v.requested,
      version: v.version,
    };
  const s = { packs: v.packs };
  const tip = v.tip;
  // Owners cost the engine a CODEOWNERS read and a diff: only when the rule needs them, or when
  // they aren't known for this (head, tip) yet (then they're also requested; pulls/owners.ts).
  const prev =
    d.checked === null
      ? undefined
      : (JSON.parse(d.checked) as {
          head?: string | undefined;
          tip?: string | undefined;
          owners?: Owners | undefined;
        });
  const knownOwners =
    prev?.head === p.head && prev.tip === tip ? prev.owners : undefined;
  const wantOwners = d.codeOwnersRequired === true || knownOwners === undefined;
  const [m, diff, log] = await Promise.all([
    tip === null
      ? undefined
      : engine<WithOwners>(c, "mergeability", s.packs, {
          ours: tip,
          theirs: p.head,
          owners: wantOwners,
        })
          .then(ownersOf)
          .catch(() => undefined),
    // Only the sums (stats, no files): the engine's answer doesn't grow with the pull request.
    engine<DiffStats>(c, "diff", s.packs, {
      base: tip,
      head: p.head,
      perPage: 0,
      stats: true,
    }),
    engine<Commit[]>(c, "log", s.packs, {
      start: [p.head],
      hide: tip === null ? [] : [tip],
      limit: 250,
    }),
  ]);
  const ff: MethodState = { state: "fast-forward", conflicts: [] };
  const methods: Mergeability | null =
    tip === null
      ? { merge: ff, squash: { state: "clean", conflicts: [] }, rebase: ff }
      : (m?.methods ?? null);
  const owners = m?.owners ?? knownOwners;
  const mergeable =
    methods === null
      ? "unknown"
      : methods.merge.state === "conflict"
        ? "conflict"
        : methods.merge.state === "clean"
          ? "clean"
          : "fast-forward";
  const conflicts =
    methods?.merge.state === "conflict" ? methods.merge.conflicts : null;
  const size = {
    files: diff.totalFiles,
    additions: diff.additions,
    deletions: diff.deletions,
  };
  // Note the check, then GitHub's mergeable_state and what blocks the merge, from the base's
  // protection rule (pulls/gate.ts, in the Repo DO): draft, dirty, blocked, behind, unstable,
  // clean; and the pull read back, in one Repo DO call.
  const check =
    methods === null
      ? null
      : {
          head: p.head,
          tip: tip ?? ZERO,
          mergeable,
          conflicts,
          size,
          commits: log.length,
          methods,
          ...(owners === undefined ? {} : { owners }),
        };
  const st =
    (await c.stub.settlePull(p.id, check, who(c), methods)) ??
    fail(404, "pull request not found");
  const g = st.gate;
  return {
    pull: st.pull,
    requested: st.requested,
    version: st.version,
    live: {
      mergeable: methods === null ? null : mergeable !== "conflict",
      rebaseable:
        methods === null
          ? null
          : methods.rebase.state !== "conflict" &&
            methods.rebase.state !== "unavailable",
      mergeableState: g?.mergeableState ?? "unknown",
      blockers: g?.blockers ?? [],
      delegated: g?.delegated ?? {},
      conflicts,
      mergeability: methods,
      commits: log.length,
      size,
      codeOwners: owners,
    },
  };
}

function commitJson(
  c: CollabCtx,
  x: Commit,
  people: (email: string) => Person = () => null,
) {
  const sig = (s: Commit["author"]) => ({
    name: s.name,
    email: s.email,
    date: new Date(s.at).toISOString(),
  });
  return {
    sha: x.oid,
    node_id: btoa(`C_${x.oid}`),
    url: `${c.apiBase}/commits/${x.oid}`,
    html_url: `${c.htmlBase}/commit/${x.oid}`,
    commit: {
      author: sig(x.author),
      committer: sig(x.committer),
      message: x.message,
      tree: null,
      comment_count: 0,
    },
    author: people(x.author.email),
    committer: people(x.committer.email),
    parents: x.parents.map((p) => ({
      sha: p,
      url: `${c.apiBase}/commits/${p}`,
    })),
  };
}

function fileJson(c: CollabCtx, head: string, f: DiffFile) {
  return {
    sha: null,
    filename: f.path,
    status: f.status,
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
    changes: (f.additions ?? 0) + (f.deletions ?? 0),
    blob_url: `${c.htmlBase}/blob/${head}/${f.path}`,
    raw_url: `${c.apiBase}/raw?ref=${head}&path=${encodeURIComponent(f.path)}`,
    contents_url: `${c.apiBase}/blob?ref=${head}&path=${encodeURIComponent(f.path)}`,
    ...(f.patch !== null && !f.binary ? { patch: f.patch } : {}),
    ...(f.oldPath !== null && f.oldPath !== f.path
      ? { previous_filename: f.oldPath }
      : {}),
    ...(f.hl !== undefined && f.patch !== null && !f.binary
      ? { hl: f.hl }
      : {}),
    // githost's: why the diff budget left the patch out (docs/api/repositories.md).
    ...(f.omitted !== undefined && f.omitted !== null
      ? { omitted: f.omitted }
      : {}),
  };
}

const branch = (v: string) => {
  const b = v.includes(":") ? v.slice(v.indexOf(":") + 1) : v;
  return b.startsWith("refs/") ? b : `refs/heads/${b}`;
};

function lineComment(
  v: Record<string, unknown>,
  inReplyTo: number | null,
): LineComment {
  const num = (x: unknown, f: string) =>
    x === undefined || x === null
      ? null
      : Number.isInteger(x) && (x as number) > 0
        ? (x as number)
        : fail(422, `${f} must be a positive integer`);
  const side = (x: unknown, f: string) =>
    x === undefined || x === null
      ? null
      : oneOf(x as string, ["LEFT", "RIGHT"] as const, "RIGHT", f);
  const text = str(v.body, "body");
  if (text.trim() === "") fail(422, "body cannot be blank");
  if (inReplyTo !== null)
    return {
      body: text,
      path: "",
      line: null,
      side: "RIGHT",
      startLine: null,
      startSide: null,
      inReplyTo,
      commitId: null,
    };
  const line = num(v.line ?? v.position, "line");
  if (v.subject_type !== "file" && line === null)
    fail(422, "line is required (or subject_type: file)");
  return {
    body: text,
    path: str(v.path, "path", 4096),
    line: v.subject_type === "file" ? null : line,
    side: side(v.side, "side") ?? "RIGHT",
    startLine: num(v.start_line, "start_line"),
    startSide: side(v.start_side, "start_side"),
    inReplyTo: null,
    commitId: optStr(v.commit_id, "commit_id", 40) ?? null,
  };
}

/**
 * GitHub's diff_hunk for new line comments, from one engine call: the pull request's diff
 * (merge-base(target tip at this revision, commit)..commit) at each comment's line. Replies and
 * file comments take none here (replies inherit their thread's in the store).
 */
async function withHunks(
  c: CollabCtx,
  d: PullData,
  comments: LineComment[],
  commitId: string | null,
): Promise<LineComment[]> {
  const ask = comments.filter((x) => x.inReplyTo === null && x.line !== null);
  if (ask.length === 0) return comments;
  const s = await c.stub.stateFor([]); // packs only
  const hunks = await engine<({ diffHunk: string; position: number } | null)[]>(
    c,
    "hunks",
    s.packs,
    {
      base: d.pull.base,
      mergeBase: true,
      head: commitId ?? d.pull.head,
      comments: ask.map((x) => ({ path: x.path, line: x.line, side: x.side })),
    },
  ).catch(() => null);
  if (hunks === null) return comments;
  return comments.map((x) => {
    const i = ask.indexOf(x);
    return i < 0 ? x : { ...x, diffHunk: hunks[i]?.diffHunk ?? null };
  });
}

/** A review's `comments` (POST …/reviews): each a line comment, never a reply. */
function reviewComments(v: unknown): LineComment[] {
  return (
    Array.isArray(v)
      ? v
      : v === undefined
        ? []
        : fail(422, "comments must be a list")
  ).map((x: unknown) =>
    lineComment(
      typeof x === "object" && x !== null
        ? (x as Record<string, unknown>)
        : fail(422, "bad comment"),
      null,
    ),
  );
}

/** The caller's pending review `id`, as GET …/reviews/:id answers it. */
async function pendingJson(c: CollabCtx, n: number, id: number) {
  const p =
    (await c.stub.pendingReview(n, id, c.actor.name)) ??
    fail(404, "review not found");
  return reviewJson(c, n, p.review);
}

async function patchFrom(
  c: CollabCtx,
  v: Record<string, unknown>,
  d: PullData,
): Promise<IssuePatch> {
  const own = d.pull.author === c.actor.name;
  if (!own && !c.can("pulls:triage"))
    fail(
      403,
      "only the author or someone with triage access can edit this pull request",
    );
  const p: IssuePatch = {};
  const title = optStr(v.title, "title", 1024);
  if (title !== undefined)
    p.title = title.trim() === "" ? fail(422, "title cannot be blank") : title;
  const b = nullStr(v.body, "body");
  if (b !== undefined) p.body = b ?? "";
  if (v.state !== undefined)
    p.state = oneOf(
      v.state as string,
      ["open", "closed"] as const,
      "open",
      "state",
    );
  return p;
}

/**
 * Merge through the engine (method merge, squash or rebase; collab-engine's /merge). The ref
 * moves by CAS in the Repo DO, attributed to the merger. Protected targets keep the reviews
 * rule: approved, and the merger approved the current head.
 */
async function merge(
  c: CollabCtx,
  d: PullData,
  v: Record<string, unknown>,
): Promise<Response> {
  const p = d.pull;
  if (!c.can("pulls:merge", p.target))
    fail(403, "not permitted to merge into this branch");
  if (p.state === "merged") fail(405, "Pull Request is already merged");
  if (d.issue.state === "closed") fail(405, "Pull Request is closed");
  if (p.draft === 1) fail(405, "Pull Request is still a draft");
  const method = oneOf(
    nullStr(v.merge_method, "merge_method") ?? null,
    ["merge", "squash", "rebase"] as const,
    "merge",
    "merge_method",
  );
  const sha = optStr(v.sha, "sha", 40);
  // An empty sha asks for no check, as a missing one.
  if (sha !== undefined && sha !== "" && sha !== p.head)
    fail(409, "Head branch was modified. Review and try the merge again.");
  // The one merge path (pulls/merge.ts), shared with auto-merge: the protection rule first
  // (every blocker and its hint), then the engine's merge, then the Repo DO moves the base.
  const out = await mergePullNow(
    c.env,
    c.stub,
    c.key,
    c.actor,
    who(c),
    {
      pull: {
        id: p.id,
        head: p.head,
        target: p.target,
        author: p.author,
        authorId: p.authorId,
        title: d.issue.title,
      },
      method,
      title: optStr(v.commit_title, "commit_title", 1024) ?? null,
      message: optStr(v.commit_message, "commit_message") ?? null,
    },
    c.paths,
  );
  if (out.ok)
    return reply({
      sha: out.sha,
      merged: true,
      message: "Pull Request successfully merged",
      merge_method: out.method,
    });
  if (out.blockers !== undefined) blocked(out.blockers);
  return fail(
    out.status,
    out.message,
    out.conflicts === undefined ? undefined : { conflicts: out.conflicts },
  );
}

/**
 * The body of a review comment's ```suggestion block (the lines that replace the commented
 * range; empty: delete them), or null if it has none.
 */
export function suggestionOf(body: string): string | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const open = lines.findIndex((l) =>
    /^\s*(`{3,}|~{3,})suggestion\s*$/.test(l),
  );
  if (open < 0) return null;
  const fence = lines[open]?.trim().match(/^(`{3,}|~{3,})/)?.[1];
  if (fence === undefined) return null;
  const close = lines.findIndex(
    (l, i) =>
      i > open &&
      l.trim().startsWith(fence.charAt(0)) &&
      l.trim().length >= fence.length &&
      /^[`~]+$/.test(l.trim()),
  );
  if (close < 0) return null;
  return lines.slice(open + 1, close).join("\n");
}

/**
 * Apply the suggestions in review comments as one commit on the head (the engine writes it:
 * committer the applier, co-authors the suggesters), then move the head by CAS. Who may: anyone
 * who may write the head branch; for a refs/for pull request, its author or a reviewer of its
 * target.
 */
async function applySuggestions(
  c: CollabCtx,
  n: number,
  v: Record<string, unknown>,
): Promise<Response> {
  const ids =
    Array.isArray(v.comments) &&
    v.comments.length > 0 &&
    v.comments.length <= 100 &&
    v.comments.every((x) => Number.isInteger(x))
      ? [...new Set(v.comments as number[])]
      : fail(422, "comments must be a list of 1 to 100 review comment ids");
  const d = await pullOr404(c, n);
  const p = d.pull;
  if (p.state === "merged" || d.issue.state === "closed")
    fail(422, "pull request is closed");
  const may =
    p.headRef === null
      ? p.author === c.actor.name || c.can("pulls:review", p.target)
      : c.can("contents:write", p.headRef);
  if (!may)
    fail(
      403,
      p.headRef === null
        ? "only the author or a reviewer of the target can apply suggestions"
        : "not permitted to push to the head branch",
    );
  const comments = await c.stub.lineCommentsById(n, ids);
  const edits = ids.map((id) => {
    const m =
      comments.find((x) => x.id === id) ??
      fail(404, `review comment ${id} not found on this pull request`);
    if (m.line === null || m.path === null)
      fail(422, `comment ${id} is not on a line`);
    if ((m.side ?? "RIGHT") !== "RIGHT")
      fail(
        422,
        `comment ${id} is on the old side of the diff; suggestions apply to the new side`,
      );
    const replacement =
      suggestionOf(m.body) ??
      fail(422, `comment ${id} has no suggestion block`);
    return {
      path: m.path,
      startLine: m.startLine ?? m.line,
      endLine: m.line,
      replacement,
      expectedAt: m.commitId ?? m.originalCommitId ?? p.head,
    };
  });
  // Packs, and the push hooks on the head branch's move (pushhooks/write.ts).
  const s = await c.stub.stateFor([], p.headRef ?? undefined);
  const authors = [...new Set(comments.map((m) => m.author))];
  const message =
    optStr(v.commit_message, "commit_message") ??
    (ids.length === 1
      ? "Apply suggestion from code review"
      : "Apply suggestions from code review");
  const out = await engine<{
    oid: string;
    pack: { key: string; objects: number; bytes: number };
    hooks?: EngineHooks & { error?: string | undefined };
  }>(c, "suggest", s.packs, {
    key: `${c.key}/${Date.now()}-${crypto.randomUUID()}.pack`,
    head: p.head,
    edits,
    message,
    ...gitIdentity({ login: c.actor.name, id: c.actor.id }, noreplyHost(c.env)),
    // Suggestions' authors are known by login here: their emails carry no id.
    coAuthors: authors.map((a) =>
      gitIdentity({ login: a }, noreplyHost(c.env)),
    ),
    // The host's clock (the ref log's and events'), not the engine machine's.
    now: Math.floor(Date.now() / 1000),
    ...(s.hooks !== undefined && s.hooks !== null
      ? {
          hooks: {
            ref: s.hooks.ref,
            ...(s.hooks.spec !== undefined ? { spec: s.hooks.spec } : {}),
            ...(s.hooks.head !== undefined ? { head: s.hooks.head } : {}),
          },
        }
      : {}),
  });
  // Push hooks judge the head branch's move as a push of the commit (as no admin: suggestions
  // never change the hooks): a refusal leaves the pack unrecorded and deleted, the runs witnessed.
  if (s.hooks !== undefined && s.hooks !== null && p.headRef !== null) {
    const [headRef, headTip] = s.hooks.head ?? [];
    const v = await judgeWrite(
      {
        env: c.env,
        repoKey: c.key,
        reg: s.hooks.reg,
        packs: s.packs,
        update: { ref: p.headRef, old: p.head, new: out.oid },
        head:
          headRef === undefined
            ? null
            : { ref: headRef, oid: headTip ?? ZERO_ID },
        pusher: { name: c.actor.name, kind: c.actor.kind },
        admin: false,
        hooksGranted: false,
        adminOnly:
          "Suggestions apply as no admin and check no path grants, so a change to .githost/ through them is refused: commit it to the branch yourself, by a push or the files API.",
        registering: () => c.stub.pushHookRegistering(),
        bundleCode: async (bundle) => {
          const code = await c.stub.pushHookBundle(bundle);
          if (code === undefined)
            throw new Error("the registration changed meanwhile");
          return code;
        },
      },
      out.hooks ?? { error: "the engine's suggest didn't answer them" },
    );
    if (v.write !== undefined)
      await c.stub.pushHookRuns(v.write.agent, v.write.runs);
    if (v.refused !== null) {
      if (out.pack.objects > 0)
        await deletePacks(c.env, [out.pack.key]).catch(() => {});
      fail(422, v.refused);
    }
  }
  if (out.pack.objects > 0)
    await c.stub.addPack(
      out.pack.key,
      out.pack.objects,
      out.pack.bytes,
      1,
      c.actor.name,
      undefined,
      [out.oid],
    );
  const revision = unwrap<number>(
    await write(c, {
      op: "applySuggestions",
      n,
      old: p.head,
      new: out.oid,
      comments: ids,
    }),
  );
  return reply({ sha: out.oid, applied: ids, revision }, 201);
}

async function requested(c: CollabCtx, n: number) {
  return c.stub.requestedReviewers(n);
}

export const pullRoutes: Route[] = [
  // ---- review comments across the repository (before /pulls/:number) ----
  {
    method: "GET",
    pattern: "/pulls/comments",
    action: "pulls:read",
    async handler(c) {
      const pg = paging(c.url);
      const r = await c.stub.allReviewComments(pg.page, pg.perPage);
      return page(
        c.url,
        r.items.map((m) => reviewCommentJson(c, m)),
        r.total,
        pg,
      );
    },
  },
  {
    method: "GET",
    pattern: "/pulls/comments/:id",
    action: "pulls:read",
    async handler(c) {
      const id = int(c.params.id, "comment");
      const m =
        (await c.stub.commentById(id)) ??
        (await c.stub.pendingComment(id, c.actor.name));
      if (m === undefined || m.path === null)
        return fail(404, "comment not found");
      return reply(reviewCommentJson(c, m));
    },
  },
  ...(["PATCH", "DELETE"] as const).map((method): Route => ({
    method,
    pattern: "/pulls/comments/:id",
    action: "pulls:write",
    async handler(c) {
      const id = int(c.params.id, "comment");
      // A comment of your pending review: yours alone to change.
      const draft = await c.stub.pendingComment(id, c.actor.name);
      if (draft !== undefined) {
        if (method === "DELETE") {
          unwrap(await write(c, { op: "deletePendingComment", id }));
          return reply(null, 204);
        }
        unwrap(
          await write(c, {
            op: "editPendingComment",
            id,
            body: str((await body(c.req)).body, "body"),
          }),
        );
        return reply(
          reviewCommentJson(
            c,
            (await c.stub.pendingComment(id, c.actor.name)) ??
              fail(404, "comment not found"),
          ),
        );
      }
      const m = await c.stub.commentById(id);
      if (m === undefined || m.path === null)
        return fail(404, "comment not found");
      if (m.author !== c.actor.name && !c.can("pulls:triage"))
        fail(403, "only the comment's author or someone with triage access");
      if (method === "DELETE") {
        unwrap(await write(c, { op: "deleteComment", id }));
        return reply(null, 204);
      }
      unwrap(
        await write(c, {
          op: "editComment",
          id,
          body: str((await body(c.req)).body, "body"),
        }),
      );
      const edited =
        (await c.stub.commentById(id)) ?? fail(404, "comment not found");
      return reply(reviewCommentJson(c, edited));
    },
  })),
  ...(["GET", "POST"] as const).map((method): Route => ({
    method,
    pattern: "/pulls/comments/:id/reactions",
    action: method === "GET" ? "pulls:read" : "pulls:write",
    async handler(c) {
      const id = int(c.params.id, "comment");
      const m = await c.stub.commentById(id);
      if (m === undefined || m.path === null)
        return fail(404, "comment not found");
      return reactionRoutes(c, "comment", id);
    },
  })),

  // ---- pull requests ----
  {
    method: "GET",
    pattern: "/pulls",
    action: "pulls:read",
    async handler(c) {
      const q = c.url.searchParams;
      const pg = paging(c.url);
      const head = query(c.url, "head");
      const base = query(c.url, "base");
      const r = await c.stub.pulls({
        state: oneOf(
          q.get("state"),
          ["open", "closed", "all"] as const,
          "open",
          "state",
        ),
        head: head === undefined ? undefined : branch(head),
        base: base === undefined ? undefined : branch(base),
        sort: oneOf(
          q.get("sort"),
          ["created", "updated", "popularity", "long-running"] as const,
          "created",
          "sort",
        ),
        direction: oneOf(
          q.get("direction"),
          ["asc", "desc"] as const,
          "desc",
          "direction",
        ),
        ...pg,
      });
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      return withHeaders(
        page(
          c.url,
          r.items.map((d) => pullJson(c, d)),
          r.total,
          pg,
        ),
        cond.headers,
      );
    },
  },
  {
    // GitHub's "List pull requests associated with a commit": the pull requests that landed as this
    // commit (merge_commit_sha: a merge, a squash, or a rebase's tip) and the open ones whose head
    // it is. A branch name stands for its tip. One Repo DO call (pulls/store.ts commitPulls).
    method: "GET",
    pattern: "/commits/:sha/pulls",
    action: "pulls:read",
    async handler(c) {
      const sha = c.params.sha ?? fail(404, "Not Found");
      const pg = paging(c.url);
      const r =
        (await c.stub.commitPulls(sha, pg)) ??
        fail(422, `No commit found for SHA: ${sha}`);
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      return withHeaders(
        page(
          c.url,
          r.items.map((d) => pullJson(c, d)),
          r.total,
          pg,
        ),
        cond.headers,
      );
    },
  },
  {
    method: "POST",
    pattern: "/pulls",
    action: "pulls:write",
    async handler(c) {
      const v = await body(c.req);
      if (v.issue !== undefined)
        fail(
          422,
          "converting an issue to a pull request is not supported; open one with title",
        );
      const title = str(v.title, "title", 1024);
      if (title.trim() === "") fail(422, "title cannot be blank");
      const spec = str(v.head, "head", 1000);
      const fork = forkHead(c, spec, v.head_repo);
      if (fork !== undefined)
        return openFromFork(c, fork, {
          title,
          body: nullStr(v.body, "body") ?? "",
          target: branch(str(v.base, "base", 1000)),
          draft: v.draft === true,
        });
      const headRef = branch(
        spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec,
      );
      const target = branch(str(v.base, "base", 1000));
      const s = await c.stub.stateFor([headRef, target]); // the two branches only (Repo.stateFor)
      const head =
        s.refs.find((r) => r.name === headRef)?.oid ??
        fail(
          422,
          `head: no branch ${headRef.replace(/^refs\/heads\//, "")}; push it first`,
        );
      if (!s.refs.some((r) => r.name === target))
        fail(422, `base: no branch ${target.replace(/^refs\/heads\//, "")}`);
      if (s.refs.find((r) => r.name === target)?.oid === head)
        fail(
          422,
          `No commits between ${target.replace(/^refs\/heads\//, "")} and ${headRef.replace(/^refs\/heads\//, "")}`,
        );
      const n = unwrap<number>(
        await write(c, {
          op: "openPull",
          pull: {
            title,
            body: nullStr(v.body, "body") ?? "",
            target,
            topic: "",
            headRef,
            head,
            draft: v.draft === true,
            association: c.association(),
          },
        }),
      );
      const pr = (await c.stub.pull(n)) ?? fail(404, "pull request not found");
      return reply(pullJson(c, pr), 201, {
        location: `${c.apiBase}/pulls/${n}`,
      });
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const as = textFormat(c.req);
      if (as !== undefined) return pullText(c, n, as);
      let view =
        (await c.stub.pullView(n)) ?? fail(404, "pull request not found");
      // A fork's head can go without this repository changing, so look before any 304 (1
      // subrequest; found gone: marked here, the answer changed, no 304).
      const gone = await forkGone(c, n, view.pull);
      if (gone !== undefined) view = { ...view, pull: gone };
      // Unchanged since the caller's copy: 304 before the engine (api/v3.ts conditional).
      else {
        const cond = await c.conditional(view.version);
        if (cond.notModified !== null) return cond.notModified;
      }
      const settled = await live(c, view);
      // The validator is for what was read after settling (settlePull may have noted a check).
      return withHeaders(
        reply(withViewer(c, settled)),
        (await c.conditional(settled.version)).headers,
      );
    },
  },
  {
    // Ours: the pull request page's own reads in one request: the pull as GET pull answers it
    // (viewer, blockers, a fork that's gone), its first 100 reviews and first 100 review comments,
    // all from the same Repo DO call (pullView), as {pull, reviews, review_comments}: {status,
    // body, link} each, like a bundle (issues/http.ts). Fixed: GET pull's calls exactly;
    // tests/api/audit.ts holds it to its ceiling. The conversation is …/issues/:n/page, the
    // sidebar's menus …/issues/:n/lists.
    method: "GET",
    pattern: "/pulls/:number/page",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const first = { page: 1, perPage: 100 };
      const required = c.can("checks:read");
      // Presence (push/presence.ts): every tab of a pull request reads this once, so it tells
      // the viewer's Inbox here, beside the view.
      const [found] = await Promise.all([
        c.stub.pullView(n, {
          reviews: first,
          reviewComments: first,
          overlaps: true,
          required,
          pendingFor: c.actor.name,
        }),
        viewing(c, "PullRequest", n),
      ]);
      const view = found ?? fail(404, "pull request not found");
      const settled = await forkCheck(c, n, await live(c, view));
      // Each list's Link as its own GET would give it.
      const at = (path: string) => new URL(`${c.apiBase}/pulls/${n}${path}`);
      const rv = view.reviews!;
      const rc = view.reviewComments!;
      const pull = await part(reply(withViewer(c, settled)));
      const reviews = await part(
        page(
          at("/reviews"),
          rv.items.map((v) => reviewJson(c, n, v)),
          rv.total,
          first,
        ),
      );
      const reviewComments = await part(
        page(
          at("/comments"),
          rc.items.map((m) => reviewCommentJson(c, m)),
          rc.total,
          first,
        ),
      );
      const pending =
        view.pending === undefined || view.pending === null
          ? null
          : {
              review: reviewJson(c, n, view.pending.review),
              comments: view.pending.comments.map((m) =>
                reviewCommentJson(c, m),
              ),
            };
      // The pull request's, its reviews', their comments' and the viewer's pending comments'
      // Markdown as HTML, through the one renderer (../bodies.ts): at most 3 more subrequests,
      // whatever the page holds.
      await withBodiesHtml(c, [
        pull,
        reviews,
        reviewComments,
        { status: 200, body: pending?.comments ?? [] },
      ]);
      return reply({
        pull,
        reviews,
        review_comments: reviewComments,
        // Ours (V3): other branches and pull requests changing this one's files, from the same call
        // (overlap/store.ts pullOverlaps; ≤ 50 rows read). The page's "Also changing these files".
        overlaps: {
          status: 200,
          body: (view.overlaps ?? []).map((o) => overlapGroupJson(c, o)),
          link: null,
        },
        // Ours: the viewer's pending review and its comments, or null (same call): only they see it.
        pending_review: {
          status: 200,
          body: pending,
          link: null,
        },
        // The base's required checks at the head, as the view's required_checks (same call; the
        // merge box says which source each wants and what satisfied it). Absent without checks:read.
        ...(required
          ? {
              required_checks: {
                status: 200,
                body: view.required ?? [],
                link: null,
              },
            }
          : {}),
      });
    },
  },
  {
    // Ours: everything `gh pr view` / `gh pr checks` (GraphQL, api/graphql) read about one pull
    // request in one Repo DO call (pullView): the pull as GET pull answers it (viewer, blockers, a
    // fork that's gone), its first 100 reviews, review comments and conversation comments (each
    // {status, body, link} as its own GET would answer; the last 100 conversation comments too), the head commit's latest 100 check runs
    // and combined status (CI's store on the same sql, as GET …/commits/:sha/check-runs and
    // …/status answer them; null without checks:read), the head's rollup over every check and
    // status with 100 contexts from ?checks_offset= (…/commits/:sha/rollup), and the base's
    // required check contexts.
    // Fixed: GET pull's calls exactly, a 304 before the engine as GET pull does; the validator
    // is the Repo DO's version, which CI's writes move too. tests/api/audit.ts holds it.
    method: "GET",
    pattern: "/pulls/:number/view",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const first = { page: 1, perPage: 100 };
      const comments = c.can("issues:read");
      const checks = c.can("checks:read");
      // Ours: where the rollup's contexts start (GraphQL's contexts cursor past the first page).
      const rawOffset = c.url.searchParams.get("checks_offset") ?? "0";
      const checksOffset = /^\d{1,5}$/.test(rawOffset)
        ? Number(rawOffset)
        : fail(422, "checks_offset must be a whole number below 100000");
      let view =
        (await c.stub.pullView(n, {
          reviews: first,
          latest: true,
          reviewComments: first,
          ...(comments ? { comments: { perPage: 100 } } : {}),
          // CI's shapes name the repository as CI's routes do (ci/api.ts full()), not from ci_meta, unset before any CI call.
          ...(checks
            ? {
                checks: {
                  perPage: 100,
                  offset: checksOffset,
                  repo:
                    c.params.owner === undefined
                      ? (parseRepo(c.repo)?.full ?? "")
                      : `${c.params.owner}/${c.params.repo}`,
                },
                required: true,
              }
            : {}),
        })) ?? fail(404, "pull request not found");
      // As GET pull: a fork's head can go without this repository changing, so look before any 304.
      const gone = await forkGone(c, n, view.pull);
      if (gone !== undefined) view = { ...view, pull: gone };
      else {
        const cond = await c.conditional(view.version);
        if (cond.notModified !== null) return cond.notModified;
      }
      const settled = await live(c, view);
      const at = (path: string) => new URL(`${c.apiBase}${path}`);
      const rv = view.reviews!;
      const rc = view.reviewComments!;
      const cm = view.comments;
      const cl = view.commentsLast;
      const ok = <T>(v: T) =>
        typeof v === "object" && v !== null && "$error" in v ? null : v;
      return withHeaders(
        reply({
          pull: await part(reply(withViewer(c, settled))),
          reviews: await part(
            page(
              at(`/pulls/${n}/reviews`),
              rv.items.map((v) => reviewJson(c, n, v)),
              rv.total,
              first,
            ),
          ),
          // Each reviewer's latest non-comment review, over all of them (GraphQL latestReviews).
          latest_reviews: (view.latest ?? []).map((v) => reviewJson(c, n, v)),
          review_comments: await part(
            page(
              at(`/pulls/${n}/comments`),
              rc.items.map((m) => reviewCommentJson(c, m)),
              rc.total,
              first,
            ),
          ),
          comments:
            cm === undefined
              ? null
              : await part(
                  page(
                    at(`/issues/${n}/comments`),
                    cm.items.map((m) => commentJson(c, m)),
                    cm.total,
                    first,
                  ),
                ),
          // The last 100 or more (to the end), from `offset`: for a reader that wants the newest.
          comments_last:
            cl === undefined
              ? null
              : {
                  offset: cl.offset,
                  body: cl.items.map((m) => commentJson(c, m)),
                },
          check_runs: checks ? ok(view.checkRuns) : null,
          status: checks ? ok(view.status) : null,
          rollup: checks ? ok(view.rollup) : null,
          required_checks: checks ? (view.required ?? []) : null,
        }),
        (await c.conditional(settled.version)).headers,
      );
    },
  },
  {
    method: "PATCH",
    pattern: "/pulls/:number",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const v = await body(c.req);
      const patch = await patchFrom(c, v, d);
      const base =
        v.base === undefined ? null : branch(str(v.base, "base", 1000));
      // githost's own: GitHub changes it only in GraphQL (markPullRequestReadyForReview).
      if (v.draft !== undefined && typeof v.draft !== "boolean")
        fail(422, "draft must be a boolean");
      const draft = v.draft as boolean | undefined;
      unwrap(await write(c, { op: "updatePull", n, patch, base, draft }));
      const pr = (await c.stub.pull(n)) ?? fail(404, "pull request not found");
      return reply(pullJson(c, pr, undefined, await requested(c, n)));
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/commits",
    action: "pulls:read",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      const s = await c.stub.stateFor([d.pull.target]);
      const tip =
        d.pull.state === "merged"
          ? d.pull.base
          : (s.refs.find((r) => r.name === d.pull.target)?.oid ?? null);
      // GitHub lists at most PULL_COMMITS; one more says there are more, and the answer says so.
      const read = await engine<Commit[]>(c, "log", s.packs, {
        start: [d.pull.head],
        hide: tip === null ? [] : [tip],
        limit: PULL_COMMITS + 1,
      });
      const more = read.length > PULL_COMMITS;
      const log = read.slice(0, PULL_COMMITS);
      const pg = paging(c.url);
      const oldestFirst = [...log].reverse();
      const shown = oldestFirst.slice(
        (pg.page - 1) * pg.perPage,
        pg.page * pg.perPage,
      );
      // Provenance (one Repo DO call, beside the people lookup): this page's commits only.
      const [people, prov] = await Promise.all([
        commitPeople(
          c.env,
          c.origin,
          shown.flatMap((x) => [x.author.email, x.committer.email]),
        ),
        shown.length > 0
          ? c.stub.provenance(shown.map((x) => x.oid))
          : Promise.resolve({} as Record<string, ProvRow>),
      ]);
      const res = page(
        c.url,
        shown.map((x) => ({
          ...commitJson(c, x, people),
          provenance: provenanceJson(prov[x.oid], x.sessions),
        })),
        oldestFirst.length,
        pg,
      );
      // Past PULL_COMMITS: these are its newest, and the list of all is GET …/commits?sha=<head>.
      if (more)
        res.headers.set(
          "x-githost-truncated",
          `the newest ${PULL_COMMITS} of more than ${PULL_COMMITS} commits`,
        );
      return res;
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/files",
    action: "pulls:read",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      const s = await c.stub.stateFor([d.pull.target]);
      const tip =
        d.pull.state === "merged"
          ? d.pull.base
          : (s.refs.find((r) => r.name === d.pull.target)?.oid ?? null);
      // `?hl=1` (ours, /api only; /api/v3 stays GitHub's shape): each file's highlighting tokens,
      // from the engine's DiffHl (its cache, and its per-call budget: past it, files go plain).
      const hl =
        c.url.searchParams.get("hl") === "1" && !c.apiBase.includes("/api/v3/");
      // The engine builds only this page's files (≤ 100), so the answer and this Worker's memory
      // follow the page, not the pull request; totalFiles gives the Link header.
      const pg = paging(c.url);
      const diff = await engine<{ files: DiffFile[]; totalFiles: number }>(
        c,
        "diff",
        s.packs,
        {
          base: tip,
          head: d.pull.head,
          hl,
          page: pg.page,
          perPage: pg.perPage,
        },
      );
      return page(
        c.url,
        diff.files.map((f) => fileJson(c, d.pull.head, f)),
        diff.totalFiles,
        pg,
      );
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/merge",
    action: "pulls:read",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      return d.pull.state === "merged"
        ? reply(null, 204)
        : reply({ message: "Not Found" }, 404);
    },
  },
  {
    method: "PUT",
    pattern: "/pulls/:number/merge",
    action: "pulls:write",
    async handler(c) {
      const d = await pullOr404(c, int(c.params.number, "pull request"));
      const v =
        c.req.headers.get("content-length") === "0" ? {} : await body(c.req);
      return merge(c, d, v);
    },
  },

  // ---- auto-merge (pulls/automerge.ts; GitHub does it only in GraphQL) ----
  {
    method: "PUT",
    pattern: "/pulls/:number/auto-merge",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      if (!c.can("pulls:merge", d.pull.target))
        fail(403, "not permitted to merge into this branch");
      const v =
        c.req.headers.get("content-length") === "0" ? {} : await body(c.req);
      const method = oneOf(
        nullStr(v.merge_method, "merge_method") ?? null,
        ["merge", "squash", "rebase"] as const,
        "merge",
        "merge_method",
      );
      const title = optStr(v.commit_title, "commit_title", 1024) ?? null;
      const message = optStr(v.commit_message, "commit_message") ?? null;
      unwrap(
        await write(c, {
          op: "enableAutoMerge",
          n,
          method,
          title,
          message,
          admin: who(c).admin,
          teams: c.teamIds,
          id: c.actorId,
        }),
      );
      const pr = (await c.stub.pull(n)) ?? fail(404, "pull request not found");
      return reply(pullJson(c, pr, undefined, await requested(c, n)));
    },
  },
  {
    method: "DELETE",
    pattern: "/pulls/:number/auto-merge",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const by = autoMergeBy(d.pull.autoMerge);
      const mine =
        by !== undefined &&
        (by.toLowerCase() === c.actor.name.toLowerCase() ||
          d.pull.author.toLowerCase() === c.actor.name.toLowerCase());
      if (by !== undefined && !mine && !c.can("pulls:merge", d.pull.target))
        fail(
          403,
          "only who enabled auto-merge, the author, or someone who may merge turns it off",
        );
      unwrap(await write(c, { op: "disableAutoMerge", n, reason: "disabled" }));
      return reply(null, 204);
    },
  },

  // ---- the merge queue (pulls/queue.ts; GitHub does it only in GraphQL) ----
  // Enter (enqueuePullRequest): authorize 3, pull 1, Repo DO 1; a path check adds its source 1
  // and the engine's changed paths 1.
  {
    method: "PUT",
    pattern: "/pulls/:number/queue",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      if (!c.can("pulls:merge", d.pull.target))
        fail(403, "not permitted to merge into this branch");
      await mayWritePaths(c, n);
      const v =
        c.req.headers.get("content-length") === "0" ? {} : await body(c.req);
      // An empty expected_head_sha expects nothing, as an absent one does.
      const sha = optStr(v.expected_head_sha, "expected_head_sha", 40);
      const expected = sha === "" ? undefined : sha;
      if (v.jump !== undefined && typeof v.jump !== "boolean")
        fail(422, "jump must be a boolean");
      const e = unwrap<Parameters<typeof queueEntryJson>[1]>(
        await c.stub.queueEnqueue(c.actor, n, {
          expected,
          jump: v.jump === true,
          admin: who(c).admin,
          teams: c.teamIds,
          id: c.actorId,
        }),
      );
      return reply(queueEntryJson(c, e));
    },
  },
  // Leave (dequeuePullRequest): the enqueuer, the author, or anyone who may merge. Authorize 3, pull 1, Repo DO 1.
  {
    method: "DELETE",
    pattern: "/pulls/:number/queue",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const e = d.queue ?? fail(404, "pull request is not in a merge queue");
      const lc = c.actor.name.toLowerCase();
      if (
        e.enqueuer.toLowerCase() !== lc &&
        d.pull.author.toLowerCase() !== lc &&
        !c.can("pulls:merge", d.pull.target)
      )
        fail(
          403,
          "only who added it, the author, or someone who may merge takes it out of the merge queue",
        );
      unwrap(await c.stub.queueDequeue(c.actor, n));
      // The entry as it was (dequeuePullRequest's payload).
      return reply(queueEntryJson(c, e));
    },
  },
  // A branch's merge queue (Repository.mergeQueue): the default branch's, or `?branch=`. Authorize 3, Repo DO 1.
  {
    method: "GET",
    pattern: "/merge-queue",
    action: "pulls:read",
    async handler(c) {
      const b = query(c.url, "branch");
      const q = await c.stub.mergeQueue(
        b === undefined
          ? undefined
          : b.startsWith("refs/")
            ? b
            : `refs/heads/${b}`,
      );
      if (q.base === undefined)
        return fail(404, "the default branch has no merge queue");
      const branchName = q.base.replace(/^refs\/heads\//, "");
      if (q.config === undefined)
        return fail(404, `${branchName} has no merge queue`);
      return reply({
        branch: branchName,
        url: `${c.htmlBase}/queue/${encodeURIComponent(branchName)}`,
        configuration: {
          ...queueParams(q.config.config),
          required_checks: q.config.contexts,
        },
        entries: q.entries.map((e) => queueEntryJson(c, e)),
      });
    },
  },

  // ---- reviews ----
  {
    method: "GET",
    pattern: "/pulls/:number/reviews",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const pg = paging(c.url);
      const r =
        (await c.stub.pullReviews(n, pg.page, pg.perPage, c.actor.name)) ??
        fail(404, "pull request not found");
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      // The caller's own pending review, last (it is the newest id), as GitHub lists it.
      const mine = r.pending === undefined ? [] : [r.pending];
      const total = r.total + mine.length;
      const last = pg.page * pg.perPage >= total;
      return withHeaders(
        page(
          c.url,
          [...r.items, ...(last ? mine : [])].map((v) => reviewJson(c, n, v)),
          total,
          pg,
        ),
        cond.headers,
      );
    },
  },
  {
    method: "POST",
    pattern: "/pulls/:number/reviews",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const v = await body(c.req);
      // Without an event: a pending review, only its author sees it until it's submitted.
      if (v.event === undefined || v.event === null || v.event === "PENDING") {
        // Nothing is sent until it's submitted, so neither is the choice of how.
        if (v.reach !== undefined && v.reach !== null)
          fail(
            422,
            "reach is chosen when the review is submitted (POST …/reviews/:id/events)",
          );
        const comments = await withHunks(
          c,
          d,
          reviewComments(v.comments),
          optStr(v.commit_id, "commit_id", 40) ?? null,
        );
        const id = unwrap<number>(
          await write(c, {
            op: "startPending",
            n,
            body: nullStr(v.body, "body") ?? "",
            commitId: optStr(v.commit_id, "commit_id", 40) ?? null,
            comments,
          }),
        );
        return reply(await pendingJson(c, n, id));
      }
      const event = oneOf(
        v.event as string,
        ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const,
        "COMMENT",
        "event",
      );
      const text = nullStr(v.body, "body") ?? "";
      if (event !== "COMMENT") {
        // The author rule (the author and the author's own Bots) is checked in the store
        // by canDecide (pulls/store.ts submitReview), the same check every review path uses.
        if (!c.can("pulls:review", d.pull.target))
          fail(403, "not permitted to review changes into this branch");
      }
      if (
        event !== "APPROVE" &&
        text.trim() === "" &&
        !(Array.isArray(v.comments) && v.comments.length > 0)
      )
        fail(422, "body is required for REQUEST_CHANGES and COMMENT");
      const comments = reviewComments(v.comments);
      const commitId = optStr(v.commit_id, "commit_id", 40) ?? null;
      const id = unwrap<number>(
        await write(c, {
          op: "review",
          n,
          event,
          body: text,
          commitId,
          comments: await withHunks(c, d, comments, commitId),
          teams: c.teams,
          reach: reachAsk(c, v),
        }),
      );
      const rv =
        (await c.stub.pullReview(n, id)) ?? fail(404, "review not found");
      return reply(reviewJson(c, n, rv));
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/reviews/:id",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const v =
        (await c.stub.pullReview(n, id)) ??
        (await c.stub.pendingReview(n, id, c.actor.name))?.review ??
        fail(404, "review not found");
      return reply(reviewJson(c, n, v));
    },
  },
  {
    method: "PUT",
    pattern: "/pulls/:number/reviews/:id",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const text = str((await body(c.req)).body, "body");
      const mine = await c.stub.pendingReview(n, id, c.actor.name);
      if (mine !== undefined) {
        unwrap(await write(c, { op: "editPending", n, id, body: text }));
        return reply(await pendingJson(c, n, id));
      }
      unwrap(await write(c, { op: "editReview", n, id, body: text }));
      const rv =
        (await c.stub.pullReview(n, id)) ?? fail(404, "review not found");
      return reply(reviewJson(c, n, rv));
    },
  },
  {
    // GitHub's: delete your pending review (a submitted one can't be). Repo DO 2.
    method: "DELETE",
    pattern: "/pulls/:number/reviews/:id",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const mine =
        (await c.stub.pendingReview(n, id, c.actor.name)) ??
        ((await c.stub.pullReview(n, id)) !== undefined
          ? fail(422, "only a pending review can be deleted")
          : fail(404, "review not found"));
      unwrap(await write(c, { op: "deletePending", n, id }));
      return reply(reviewJson(c, n, mine.review));
    },
  },
  {
    // GitHub's: submit your pending review with a verdict, as one review. Authorize 3, Repo DO 2.
    method: "POST",
    pattern: "/pulls/:number/reviews/:id/events",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const d = await pullOr404(c, n);
      const v = await body(c.req);
      const event = oneOf(
        str(v.event, "event"),
        ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const,
        "COMMENT",
        "event",
      );
      if (event !== "COMMENT" && !c.can("pulls:review", d.pull.target))
        fail(403, "not permitted to review changes into this branch");
      unwrap(
        await write(c, {
          op: "submitPending",
          n,
          id,
          event,
          body: nullStr(v.body, "body") ?? null,
          teams: c.teams,
          reach: reachAsk(c, v),
        }),
      );
      const rv =
        (await c.stub.pullReview(n, id)) ?? fail(404, "review not found");
      return reply(reviewJson(c, n, rv));
    },
  },
  {
    method: "PUT",
    pattern: "/pulls/:number/reviews/:id/dismissals",
    action: "pulls:triage",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const d = await pullOr404(c, n);
      if (!c.can("pulls:review", d.pull.target))
        fail(403, "not permitted to dismiss reviews on this branch");
      unwrap(
        await write(c, {
          op: "dismissReview",
          n,
          id,
          message: str((await body(c.req)).message, "message"),
        }),
      );
      const rv =
        (await c.stub.pullReview(n, id)) ?? fail(404, "review not found");
      return reply(reviewJson(c, n, rv));
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/reviews/:id/comments",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const pg = paging(c.url);
      const mine = await c.stub.pendingReview(n, id, c.actor.name);
      if (mine !== undefined) {
        const from = (pg.page - 1) * pg.perPage;
        return page(
          c.url,
          mine.comments
            .slice(from, from + pg.perPage)
            .map((m) => reviewCommentJson(c, m)),
          mine.comments.length,
          pg,
        );
      }
      const r =
        (await c.stub.reviewComments(n, id, pg.page, pg.perPage)) ??
        fail(404, "pull request not found");
      return page(
        c.url,
        r.items.map((m) => reviewCommentJson(c, m)),
        r.total,
        pg,
      );
    },
  },
  {
    // Ours: add a line comment (or a reply to a thread) to your pending review, as GraphQL's
    // addPullRequestReviewThread does on GitHub. Authorize 3, pull 1, engine ≤1 (its diff hunk),
    // Repo DO 2.
    method: "POST",
    pattern: "/pulls/:number/reviews/:id/comments",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "review");
      const d = await pullOr404(c, n);
      const v = await body(c.req);
      const replyTo =
        v.in_reply_to === undefined
          ? null
          : Number.isInteger(v.in_reply_to)
            ? (v.in_reply_to as number)
            : fail(422, "in_reply_to must be a comment id");
      const one = lineComment(v, replyTo);
      const [withHunk] =
        replyTo === null ? await withHunks(c, d, [one], one.commitId) : [one];
      const cid = unwrap<number>(
        await write(c, {
          op: "addPendingComment",
          n,
          id,
          comment: withHunk ?? one,
        }),
      );
      const m =
        (await c.stub.pendingComment(cid, c.actor.name)) ??
        fail(404, "comment not found");
      return reply(reviewCommentJson(c, m), 201);
    },
  },

  // ---- review comments ----
  {
    method: "GET",
    pattern: "/pulls/:number/comments",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const pg = paging(c.url);
      const r =
        (await c.stub.reviewComments(n, null, pg.page, pg.perPage)) ??
        fail(404, "pull request not found");
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      return withHeaders(
        page(
          c.url,
          r.items.map((m) => reviewCommentJson(c, m)),
          r.total,
          pg,
        ),
        cond.headers,
      );
    },
  },
  {
    method: "POST",
    pattern: "/pulls/:number/comments",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const v = await body(c.req);
      const reply_to =
        v.in_reply_to === undefined
          ? null
          : Number.isInteger(v.in_reply_to)
            ? (v.in_reply_to as number)
            : fail(422, "in_reply_to must be a comment id");
      const comment = lineComment(v, reply_to);
      const [withHunk] =
        reply_to === null
          ? await withHunks(
              c,
              await pullOr404(c, n),
              [comment],
              comment.commitId,
            )
          : [comment];
      if (withHunk === undefined)
        throw new Error("withHunks answers one comment per comment");
      const id = unwrap<number>(
        await write(c, {
          op: "lineComment",
          n,
          comment: withHunk,
          reach: reachAsk(c, v),
        }),
      );
      const made =
        (await c.stub.commentById(id)) ?? fail(404, "comment not found");
      return reply(reviewCommentJson(c, made), 201, {
        location: `${c.apiBase}/pulls/comments/${id}`,
      });
    },
  },
  {
    method: "POST",
    pattern: "/pulls/:number/comments/:id/replies",
    action: "pulls:write",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const v = await body(c.req);
      const id = unwrap<number>(
        await write(c, {
          op: "lineComment",
          n,
          comment: lineComment(v, int(c.params.id, "comment")),
          reach: reachAsk(c, v),
        }),
      );
      const made =
        (await c.stub.commentById(id)) ?? fail(404, "comment not found");
      return reply(reviewCommentJson(c, made), 201);
    },
  },

  // ---- review threads (githost; GitHub resolves them only through GraphQL) ----
  {
    method: "GET",
    pattern: "/pulls/:number/threads",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const pg = paging(c.url);
      const r =
        (await c.stub.reviewThreads(n, pg.page, pg.perPage)) ??
        fail(404, "pull request not found");
      const cond = await c.conditional(r.version);
      if (cond.notModified !== null) return cond.notModified;
      return withHeaders(
        page(
          c.url,
          r.items.map((t) => threadJson(c, n, t, r.head)),
          r.total,
          pg,
        ),
        cond.headers,
      );
    },
  },
  {
    method: "GET",
    pattern: "/pulls/:number/threads/:id",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const d = await pullOr404(c, n);
      const t =
        (await c.stub.reviewThread(n, int(c.params.id, "thread"))) ??
        fail(404, "review thread not found");
      return reply(threadJson(c, n, t, d.pull.head));
    },
  },
  ...(["PUT", "DELETE"] as const).map((method) => ({
    method,
    pattern: "/pulls/:number/threads/:id/resolution",
    action: "pulls:write" as const,
    async handler(c: CollabCtx) {
      const n = int(c.params.number, "pull request");
      const id = int(c.params.id, "thread");
      const d = await pullOr404(c, n);
      unwrap<boolean>(
        await write(c, {
          op: "resolveThread",
          n,
          id,
          resolved: method === "PUT",
          triage: c.can("pulls:triage"),
        }),
      );
      const t =
        (await c.stub.reviewThread(n, id)) ??
        fail(404, "review thread not found");
      return reply(threadJson(c, n, t, d.pull.head));
    },
  })),

  // ---- suggestions (githost: GitHub applies them only from its UI) ----
  {
    method: "POST",
    pattern: "/pulls/:number/suggestions",
    action: "pulls:write",
    async handler(c) {
      return applySuggestions(
        c,
        int(c.params.number, "pull request"),
        await body(c.req),
      );
    },
  },

  // ---- requested reviewers ----
  {
    method: "GET",
    pattern: "/pulls/:number/requested_reviewers",
    action: "pulls:read",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      await pullOr404(c, n);
      return reply({
        users: (await requested(c, n)).map((r) => user(c, r.login, r.kind)),
        teams: [],
      });
    },
  },
  ...(["POST", "DELETE"] as const).map((method): Route => ({
    method,
    pattern: "/pulls/:number/requested_reviewers",
    action: "pulls:triage",
    async handler(c) {
      const n = int(c.params.number, "pull request");
      const logins = strList((await body(c.req)).reviewers ?? [], "reviewers");
      const who =
        method === "POST"
          ? await collaborators(c, logins, "reviewers")
          : logins.map((login) => ({ login, kind: "agent" as const }));
      unwrap(
        await write(c, {
          op: "reviewers",
          n,
          who,
          remove: method === "DELETE",
        }),
      );
      const pr = (await c.stub.pull(n)) ?? fail(404, "pull request not found");
      return reply(
        pullJson(c, pr, undefined, await requested(c, n)),
        method === "POST" ? 201 : 200,
      );
    },
  })),
];

/** One other branch or pull request changing some of this pull request's files (overlap/store.ts pullOverlaps), for the page. */
function overlapGroupJson(
  c: CollabCtx,
  o: ReturnType<typeof pullOverlaps>[number],
) {
  const branch = o.ref.startsWith("refs/heads/")
    ? o.ref.slice("refs/heads/".length)
    : null;
  return {
    ref: o.ref,
    branch,
    pull_request:
      o.pr === null
        ? null
        : {
            number: o.pr,
            url: `${c.apiBase}/pulls/${o.pr}`,
            html_url: `${c.htmlBase}/pull/${o.pr}`,
          },
    agent: { login: o.agent, type: o.agent_kind === "agent" ? "Bot" : "User" },
    on_behalf_of:
      o.agent_kind === "agent" && o.author !== o.agent
        ? { login: o.author }
        : null,
    pushed_at: new Date(o.last_push_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
    paths: o.paths,
  };
}
