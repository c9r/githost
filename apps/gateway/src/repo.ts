import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { isJsonObject, type Json, type JsonObject, parseJson } from "./json";
import { absentAnswer, isUnbuilt, markBuilt, startGuarded } from "./construct";
import { gitIdentity, noreplyHost } from "./accounts/git-identity";
import { CEILINGS } from "./ceilings";
import { budgetEntryPoints, CountedDurableObject } from "./counted";
import * as prov from "./provenance/store";
import { pitrPrepare, type PitrResult, type PitrTarget } from "./pitr";
import type { OwnerView } from "./accounts/account";
import { resolveRef } from "./code/engine";
import {
  type Association,
  type RepoPolicy,
  roleOf,
  type Subject,
} from "./auth/can";
import {
  configuredOrigin,
  type Env,
  repoStub,
  accountStubByLogin,
} from "./env";
import type { Warning } from "./plans/plans";
import { plansOn } from "./plans/plans-config";
import * as PlansCi from "./plans/plans-ci";
import * as dec from "./repo/decisions";
import type {
  ChainLink,
  Decider,
  DecisionAct,
  DecisionKind,
  PrincipalRef,
} from "./auth/can";
import type { Kind } from "./directory/directory";
import type { IndexedReview, RepoSummaryRow } from "./events/feed";
import { advertisePage, lsRefsPage, validRefName, ZERO_ID } from "./wire";
import * as cg from "./commitwasm";
import * as tm from "./treemirror";
import {
  deletePacks,
  type PackLive,
  packKey,
  reclaimPick,
  reclaimVerdict,
  repackMax,
  repackPlan,
  validPackKey,
} from "./packstore";
import { engineFetch } from "./budget";
import { BYTES, OBJECTS } from "./engine-size";
import { pruneCiEvents } from "./ci/events";
import {
  ARCHIVE_AFTER_MS,
  archiveChecks,
  archiveDue,
  expireCiLogs,
  pruneArtifactRows,
  pruneCacheRows,
  retentionDays,
} from "./ci/retention";
import {
  CiStore,
  bumpCiVersion,
  ciAlarm,
  ciOp,
  forgetSchema,
  jobLive,
  markSchemaReady,
  requiredChecksState,
  type RequiredCheck,
} from "./ci/store";
import { applyAspectMigrations } from "./migrate";
import { REPO_MIGRATIONS } from "./repo/schema";
import * as record from "./repo/record";
import { feedDrop, feedPage, feedSent } from "./repo/record-feed";
import type * as conv from "./conversations/model";
import * as convRead from "./conversations/read";
import * as exp from "./repo/export";
import {
  charge,
  chargeLate,
  limitsOf,
  type Meter,
  type Resource,
} from "./accounts/ratelimit";
import * as issues from "./issues/store";
import { type Result, StoreError } from "./issues/store";
import type { Choices, ReachAsk } from "./issues/reach";
import * as pending from "./pulls/pending";
import * as pulls from "./pulls/store";
import * as threads from "./pulls/threads";
import * as automerge from "./pulls/automerge";
import * as queue from "./pulls/queue";
import * as mergeable from "./pulls/mergeable";
import {
  type Blocker,
  type Gate,
  gate,
  type Methods,
  ruleFor,
  type Who,
} from "./pulls/gate";
import type { HeadChecks } from "./pulls/checks";
import {
  MAX_RULES,
  listRules,
  protectionSummary,
  pruneRules,
  putRule,
  runnerContexts,
  type Rule,
  type StoredRule,
} from "./pulls/protection";
import {
  type Collaborator,
  collaboratorCount,
  collaboratorsAfter,
  collaboratorsNamed,
  initAccess,
  readMeta,
  policyFor,
  removeCollaborator,
  type RepoMeta,
  type RepoPolicyPart,
  setCollaborator,
  setOwnerId,
  setProtected,
  setTeamGrant,
  setVisibility,
  type TeamGrant,
  teamGrants,
  teamGrantsAfter,
  collaboratorId,
  invite,
  invitations,
  dropInvitation,
  type Invitation,
  type InviteOutcome,
} from "./repo/access";
import { type Action, rank, type Role } from "./auth/actions";
import { JOB_ACTOR } from "./auth/jobtoken";
import { parseRepo, storageKey } from "./accounts/names";
import {
  type Asker,
  decide,
  kindOf,
  subjectHere,
  viewTeams,
} from "./auth/authorize";
import { type Owners, ownersToRequest } from "./pulls/owners";
import { ledgerName } from "./forks/store";
import {
  FORK_LINKS_ON_DELETE,
  FORK_PULLS_LISTED,
  type ForkLinks,
} from "./pulls/forks";
import {
  assetKey,
  RELEASE_UPLOAD_MS,
  type AssetRow,
  type NewRelease,
  type Release,
  type ReleasePatch,
  type Which,
  ReleaseStore,
} from "./releases/store";
import { type Base as ShapeBase, releaseJson } from "./releases/shape";
import {
  actorId,
  actorOf,
  emit,
  type EventActor,
  type NewEvent,
  type NotifySpec,
  Outbox,
  recentEvents,
  REPO_EVENTS_MAX,
  lastSeq,
  repoIdentity,
  setRepoIdentity,
  storedEvent,
  touchState,
} from "./events/emit";
import {
  PUSHED_AT_STEP_MS,
  type RepoEvent,
  type RepoFacts,
  type StateMessage,
} from "./events/emit";
import {
  type Involved,
  involveBackfill,
  involveChanged,
  involvedOf,
  involveMessages,
  involveSent,
} from "./search/involve";
import * as hooks from "./hooks/store";
import type { PreparedDelivery } from "./hooks/deliver";

/** The system as a caller (the acceptance administrator, migrations): always passed by name, never a default. */
export const SYSTEM: Actor = { repo: "", name: "admin", kind: "admin" };
import * as rs from "./search/repo";
import type { EngineCommit } from "./search/meta";
import { handleOf } from "./search/names";
import type { SearchEnv } from "./search/seam";
import { matchesAny, normalizePattern } from "./patterns";
import { commentPath, commentText } from "./conversations/shape";
import { alarmBy, alone, retain, retainBy, RETRY_FIRST_MS } from "./retention";
import * as uploads from "./repo/uploads";
import { warnIfLarge } from "./storagewatch";
import * as ov from "./overlap/store";
import { PUSHED_PULLS, type PushedPull } from "./pushhooks/types";
import * as ph from "./pushhooks/store";
import { judgeWrite, type MergeHooks, writeJudged } from "./pushhooks/write";
import { specHeader } from "./pushhooks/push";
import {
  type FileGroup,
  HOOK_ACTOR,
  type PushedJob,
  pushedHooks,
} from "./pushhooks/pushed";
import type { CheckedReaction } from "./pushhooks/check";
import type {
  PushHooksWrite,
  Registration,
  Run as PushHookRun,
} from "./pushhooks/types";
import * as wt from "./watches/store";
import { resolveDeepenNot } from "./fetch/deepen-not";
import { mayGoPublic } from "./forks/visibility";
import {
  type CutRow,
  mergedCut,
  planStream,
  splitOids,
  type StreamPlan,
} from "./fetch/plan";

/** Refs per page of a streamed advertisement (~80 bytes each on the wire). */
export const ADVERTISE_PAGE = 2000;
/**
 * Collaborators or team grants a tenant's resync takes a call (accessPage). Team grants page by
 * team id without an index: a repository has few, and a resync runs only after a lost event.
 */
export const ACCESS_PAGE_MAX = 500;

export type RefRow = {
  name: string;
  oid: string;
  peeled: string | null;
};

export interface Update {
  ref: string;
  old: string;
  new: string;
  /** For annotated tags: the object the tag points to, finally. */
  peeled?: string | null | undefined;
  /** Logged as a bypass of branch protection (internal: not in the acceptance log). */
  reason?: "bypass" | "restore" | undefined;
  /** From the engine at receive: whether the new tip has workflow files. Absent: not known. */
  workflows?: boolean | undefined;
  /**
   * From the engine at receive: whether the update isn't a fast-forward (protect.rs). Absent: not
   * known, which counts as possibly forced: the reclaim scan (frozen-pack rewrite) is then due.
   */
  forced?: boolean | undefined;
  /**
   * The live packs the engine found this update's referenced objects or tip in (receive's
   * `used`). Refused if one of them was rewritten since (reclaim): the rewrite may have dropped
   * what the check relied on.
   */
  packs?: string[] | undefined;
  /** From the engine at receive: the paths this update changes (overlap/store.ts). Absent: not asked. */
  paths?: ov.PushPaths | undefined;
  /** A commit githost made (commitFiles): its author, for the push event's head_commit. */
  author?: { name: string; email: string; username: string } | undefined;
  /** A commit githost made (commitFiles): the paths it edited, for watches (watches/store.ts). */
  edited?: string[] | undefined;
  /** And each edited path's blob before and after, when the tip's directories said them all. */
  editedOids?: Record<string, [string, string]> | undefined;
}

/**
 * A server-side commit's edited paths, each with its blob before (the tip's directory rows; the
 * zero id where it had no such file) and after (the commit's blobs; zero for a deletion), for
 * watches (watches/store.ts watchFacets). Undefined when a directory came as encoded bytes, whose
 * rows weren't read: the watch then compares the range, as before.
 */
function editedOids(
  edits: readonly FileEdit[],
  dirs: Record<string, cg.Row[]>,
  raw: Record<string, Uint8Array>,
  blobs: readonly [string, string][],
): Record<string, [string, string]> | undefined {
  const after = new Map(blobs);
  const out: Record<string, [string, string]> = {};
  for (const e of edits) {
    const i = e.path.lastIndexOf("/");
    const dir = i < 0 ? "" : e.path.slice(0, i);
    if (raw[dir] !== undefined) return undefined;
    const row = dirs[dir]?.find((r) => r[0] === e.path.slice(i + 1));
    const was = row !== undefined && row[1] !== 0o40000 ? row[2] : ZERO_ID;
    out[e.path] = [was, after.get(e.path) ?? ZERO_ID];
  }
  return out;
}

/** At most this many files, and this many bytes of content, per server-side commit (commitFiles). */
/** A full object id (SHA-1, or SHA-256): what GET …/commits/:sha/pulls looks up as is. */
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export const COMMIT_MAX_EDITS = 100;
export const COMMIT_MAX_BYTES = 1 << 20;
/** Builds per commit before giving up on a branch that keeps moving under it. */
// Each try is at most 7 subrequests (engine dirs, the pack, the push and its flush, a lost pack's
// delete): 4 keep commitFiles within CEILINGS.Repo.
const COMMIT_TRIES = 4;
// A try the push hooks judge adds the engine's push-hooks call and a Loader call: 9, so 3 tries.
const JUDGED_TRIES = 3;

/** One file of a server-side commit: new content (null deletes), its mode, and the blob last read. */
export interface FileEdit {
  path: string;
  content: Uint8Array | null;
  /** 0o100644 or 0o100755; absent keeps the existing file's mode (new files: 0o100644). */
  mode?: number | undefined;
  /** The blob the caller last read at `path`: null if it didn't exist. Absent: the branch must be at `expect`. */
  base?: string | null | undefined;
}

export interface CommitRequest {
  ref: string;
  /** The tip the caller read; null for a new branch. */
  expect: string | null;
  /** A new branch: the commit it starts from (resolved by the caller). The branch must not exist. */
  from?: string | undefined;
  edits: FileEdit[];
  message: string;
  /** The caller is a repository admin: may change the push hooks (.githost/register.ts). */
  admin?: boolean | undefined;
  /**
   * The route checked the edits against the caller's path grants and the caller is path-limited,
   * so a change to the hooks is one a grant naming .githost/ allows (pushhooks/write.ts).
   */
  hooksGranted?: boolean | undefined;
  /**
   * A comment's judged reach choices (issues/reach.ts): kept with each new file's comment id
   * (record.ts commentFileId) once the commit lands, before the record pass tells anyone.
   */
  reach?: Choices | undefined;
}

export type CommitResult =
  | {
      ok: {
        commit: string;
        tree: string;
        old: string;
        blobs: Record<string, string>;
        tries: number;
      };
    }
  | {
      conflict?: {
        tip: string;
        paths: { path: string; blob: string | null }[];
      };
      error: string;
      status: number;
    };

/** A pushed pack waiting to be recorded with the ref updates that need it. */
export type NewPack = {
  key: string;
  objects: number;
  bytes: number;
  duplicates: number;
  agent: string;
  known: string[];
  /** Commits the pack brings in, attributed to the push that brought them (first one wins). */
  commits?: string[] | undefined;
  /** The engine's proof that the pack can be fetched whole (fetch/plan.ts); absent: not proved. */
  cut?: PackCut | undefined;
};

/** What a client must have for a pack to be streamed whole, and the ref values it holds (fetch/plan.ts). */
export type PackCut = { bottom: string[]; heads: string[] };

export type PackRow = {
  key: string;
  objects: number;
  bytes: number;
  /** Objects earlier packs already hold; packs with none can be streamed back to back. */
  duplicates: number;
};

export type LogEntry = {
  agent: string;
  ref: string;
  old: string;
  new: string;
};

/** Who did something, and in which repository (the DO doesn't otherwise know its name). */
export interface Actor {
  repo: string;
  name: string;
  kind: Kind;
  /** The actor's account id, when the caller knows it (authorize's subject; null: it has none); events carry it. */
  id?: number | null;
  /** A Bot actor's owner login (delegation's author rule: auth/can.ts isAuthorish). */
  owner?: string | null;
  /** That owner's account id (provenance's on_behalf_of), when known. */
  ownerId?: number | null;
  /** That owner's type, when known: kept with the owner on actor rows (`agent_owner.type`). */
  ownerType?: "User" | "Bot" | "Organization" | null;
  /** Provenance: the push's validated `-o session=` URL, recorded on its ref_log rows. */
  session?: string | null;
  /** V2: an agent's chain (creator first, ending at a person), recorded beside its owner. */
  chain?: ChainLink[] | undefined;
}

export type Reason =
  /** An archived tip past the restore window, deleted by githost (archiveExpiryPage). */
  | "expired"
  | "push"
  | "merge"
  | "review"
  | "release"
  | "fork"
  | "suggestion"
  | "bypass"
  | "queue"
  /** A kept tip put back (code/branches.ts restoreArchived). */
  | "restore";
export type ReviewState =
  | "open"
  | "approved"
  | "rejected"
  | "merged"
  | "closed";
/** How a review reached its target: the engine's answer for the method asked for. */
export type MergeMethod = pulls.MergeMethod;

/** The event an access change appends (accessChange). */
type AccessEvent = {
  type: string;
  action: string;
  payload: Record<string, unknown>;
};

export type ReviewRow = {
  id: number;
  title: string;
  description: string;
  target: string;
  topic: string;
  author: string;
  authorKind: Kind;
  /** The author's id and a Bot author's owner, kept at write (reviews; pulls/store.ts); null on older rows. */
  authorId?: number | null;
  authorOwner?: string | null;
  authorOwnerType?: "User" | "Bot" | "Organization" | null;
  state: ReviewState;
  head: string;
  base: string | null;
  revision: number;
  mergedOid: string | null;
  mergedBy: string | null;
  createdAt: number;
  updatedAt: number;
  /** Who the review waits on (author, reviewers, merger or nobody); null until computed. */
  waitingOn: pulls.WaitingOn | null;
};

export type Check = {
  head: string;
  tip: string;
  /** "clean", "fast-forward", "conflict", "unknown", or "error": the check failed on its last try. */
  mergeable: string;
  /** When a check that failed on its last try (mergeable "error") gave up. */
  failedAt?: number | undefined;
  conflicts: string[] | null;
  size: { files: number; additions: number; deletions: number } | null;
  /** The pull request's commits at that check (≤250, the log's limit): a merged one keeps showing it. */
  commits?: number;
  /** Per merge method (pulls/routes.ts live()): {merge, squash, rebase}: {state, conflicts}. */
  methods?: Record<
    string,
    {
      state: string;
      conflicts: string[];
      conflictCommit?: string | null | undefined;
    }
  > | null;
  /** Code owners for (head, tip) (pulls/owners.ts), when the engine was asked. */
  owners?: Owners | null;
  /** The head whose paths were measured against the base (overlap/store.ts measure), once they were. */
  measured?: string;
};

/** A plan warning as meta `plans_warnings` holds it (setPlanWarnings), for the repository's GET. */
type PlanWarningRow = {
  code: string;
  level: number;
  plan: string;
  included: number;
  refused_at: number;
  message: string;
};

/** Meta `plans_warnings` (setPlanWarnings' JSON): the warnings it holds; any that isn't one is left out. */
function planWarningsOf(text: string): PlanWarningRow[] {
  const v = parseJson(text);
  if (!Array.isArray(v)) return [];
  return v.flatMap((w) => {
    if (!isJsonObject(w)) return [];
    const { code, level, plan, included, refused_at, message } = w;
    return typeof code === "string" &&
      typeof level === "number" &&
      typeof plan === "string" &&
      typeof included === "number" &&
      typeof refused_at === "number" &&
      typeof message === "string"
      ? [{ code, level, plan, included, refused_at, message }]
      : [];
  });
}

/** What the directory last heard of a repository's facts (meta `registry_sent`, JSON). */
type SentMark = { d: string | null; b: string | null; p: number | null };

/** Meta `registry_sent`: undefined when there's none, or it isn't a mark ("null": the facts go whole). */
function sentMark(text: string | undefined): SentMark | undefined {
  if (text === undefined) return undefined;
  let v: Json;
  try {
    v = parseJson(text);
  } catch {
    return undefined;
  }
  if (!isJsonObject(v)) return undefined;
  const { d, b, p } = v;
  return (d === null || typeof d === "string") &&
    (b === null || typeof b === "string") &&
    (p === null || typeof p === "number")
    ? { d, b, p }
    : undefined;
}

/** A review's stored check (reviews.checked), or undefined before the first. */
const checkOf = (raw: string | null): Check | undefined =>
  raw === null ? undefined : (JSON.parse(raw) as Check);

export const reviewRef = pulls.reviewRef;

/**
 * One per repository (idFromName(repo)): refs, the attributed ref log, accepted packs, reviews,
 * and the repository's append-only event log.
 * Ref updates are compare-and-swap inside one synchronous transaction, so concurrent pushes
 * serialize here and a stale `old` is refused rather than overwritten.
 * Events (MODEL.md §5, src/events/emit.ts) are written in the same transaction as the change
 * they describe; the outbox then sends them to the `events` queue in one sendBatch, with the
 * repository's summary and changed reviews for the index (`reviews.dirty`); an alarm retries.
 */
/** GET …/forks/network (operators): live packs and garbage listed, each, with their totals. */
export const NETWORK_LIST = 1000;
/** GET …/forks/network: repositories listed per pack in the ledger, with each pack's count. */
export const NETWORK_HOLDERS = 100;
/** GET /api/repos/:r/refs: branches and tags it lists, each (the picker; search finds the rest). */
export const REF_LIST = 100;
/** GET /api/repos/:r/refs: refs a page may name to have listed however the list is cut. */
export const REF_LIST_INCLUDE = 50;
/** GET /api/repos/:r/refs: the refs of this many latest updates are listed too (recent pushes). */
export const REF_LIST_RECENT = 30;

/** How long a merged pack stays in R2 after a repack, for fetches that listed it. */
const PACK_GRACE_MS = 15 * 60_000;
/**
 * Kept tips (docs/api/archived-refs.md): every tip a deletion or a non-fast-forward update replaces
 * stays a ref under refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>[-n], never advertised or
 * listed, for RESTORE_WINDOW_DAYS (@githost/lib's, 90: one window for everything githost keeps).
 * The rewrite's roots are every refs row, so the objects stay; the expiry pass deletes the ref after
 * the window. Writes from outside are refused (auth/can.ts).
 */
export const ARCHIVE_PREFIX = "refs/archive/";
export const RESTORE_WINDOW_DAYS = 90;
/**
 * Every ref but the kept tips, as a table: two ranges of the refs primary key ('0' follows '/').
 * Two unioned ranges, not an OR, which SQLite answers by scanning every row, kept tips included.
 */
/** The branch list's `protected=` filter scans at most this many branches (Repo.refsUnder). */
export const REF_SCAN = 10_000;
/**
 * The web's branch and tag lists sort by latest commit up to this many refs (the engine reads
 * each tip); past it they page by name.
 */
export const REF_SORT = 1_000;
const LIVE_REFS =
  "(SELECT name, oid, peeled FROM refs WHERE name < 'refs/archive/' UNION ALL SELECT name, oid, peeled FROM refs WHERE name >= 'refs/archive0')";
/** Above every kept tip's name and below every later ref's ('/' + the highest code point < '0'). */
const ARCHIVE_END = "refs/archive/\u{10FFFF}";

/** A kept tip's name: refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>[-n]. */
const KEPT = /^refs\/archive\/(.+)\/(\d{8}T\d{6}Z)(?:-\d+)?$/;

/** The ref a kept tip was, and when it was replaced (ms), or null for a name that isn't one. */
export function keptOf(name: string): { ref: string; at: number } | null {
  const m = KEPT.exec(name);
  const ref = m?.[1];
  const t = m?.[2];
  if (ref === undefined || t === undefined) return null;
  const at = Date.UTC(
    Number(t.slice(0, 4)),
    Number(t.slice(4, 6)) - 1,
    Number(t.slice(6, 8)),
    Number(t.slice(9, 11)),
    Number(t.slice(11, 13)),
    Number(t.slice(13, 15)),
  );
  return { ref: `refs/${ref}`, at };
}

/** Who made the update that kept a tip (its ref_log row). */
export type KeptBy = {
  agent: string;
  kind: string;
  agentId: number | null;
  owner: string | null;
  /** What replaced the tip: a force push (any non-fast-forward update), a deletion, a restore. */
  reason: "force_push" | "deletion" | "restore";
};

/** The most deletions one page of deleted refs reads from the log. */
const DELETED_SCAN = 500;

/** A kept tip, with who replaced it. */
export type KeptRow = RefRow & { by: KeptBy | null };

/** `yyyymmddThhmmssZ` in UTC, as the archive names stamp it (githostd's util.rs `stamp`). */
export function archiveStamp(now: number): string {
  return new Date(now)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

/** A ref the server keeps when it's replaced: not a kept tip itself, nor the queue's own refs. */
function keepsTips(ref: string): boolean {
  return (
    !ref.startsWith(ARCHIVE_PREFIX) &&
    !ref.startsWith("refs/heads/gh-readonly-queue/")
  );
}
/** The reclaim scan runs at most this often, and only after a deletion or a forced update. */
const RECLAIM_EVERY_MS = 24 * 3600_000;
/** reclaimState lists at most this many packs (the totals cover them all). */
const RECLAIM_STATE_LIST = 200;
/** The pause before the swap's forget is tried a second time (reclaim). */
const FORGET_RETRY_PAUSE_MS = 500;
/** A scan or a rewrite that failed is tried again after this. */
const RECLAIM_RETRY_MS = 10 * 60_000;
/** A rewrite under way (the engine answered 202, or the call was lost) is collected this often. */
const RECLAIM_POLL_MS = 30_000;

/** The rewrite under way (meta reclaim_job): collected by `key` until it swaps or its pack goes. */
interface ReclaimJob {
  pick: string;
  key: string;
  /** Extra packs its answers named (engine reclaim.rs `collect`): garbage if the job is dropped. */
  extras: string[];
  /**
   * The packs listed before `pick` when the job began: the rewrite leaves to them what they hold.
   * Its output is good only while every one is still listed (reclaimStale); absent on a job begun
   * before this was kept, which is dropped.
   */
  older?: string[];
}

/**
 * Why a rewrite's output can't replace its pack, or undefined when it can. The engine left out of
 * the output every reachable object a pack older than the pick held. A repack that merged one of
 * those packs left out of its own output what the pick, still listed, held (main.rs repack's
 * kept packs). Swapping both in would drop the object from every pack, so the output is good only
 * while the pick and every pack older than it at the job's start are listed.
 */
function reclaimStale(
  job: ReclaimJob,
  keys: readonly string[],
): string | undefined {
  if (!keys.includes(job.pick))
    return `${job.pick} left the list during its rewrite`;
  if (job.older === undefined)
    return `${job.pick}'s rewrite began before older packs were kept`;
  const gone = job.older.find((k) => !keys.includes(k));
  return gone === undefined
    ? undefined
    : `${gone}, older than ${job.pick}, left the list during its rewrite`;
}

/** A connectivity check's answer (Repo.checkObjects, engine reclaim.rs `check`). */
interface CheckAnswer {
  /** The check's id, which a later call collects it by; null for a repository with no storage yet. */
  id: string | null;
  running?: boolean;
  empty?: boolean;
  /** Objects the roots reach, and how many roots there were. */
  objects?: number;
  roots?: number;
  /** Objects reached that no pack holds; `missing` names the first 1,000 (`complete` false past it). */
  missing_total?: number;
  complete?: boolean;
  missing?: { id: string; root: string; is_root: boolean }[];
}

/** The engine's answer to a finished rewrite (reclaim.rs). */
interface RewriteOut {
  objects: number;
  bytes: number;
  deduplicated: number;
  extras: { key: string; objects: number; bytes: number }[];
}
/** The restore window, in ms: the expiry pass deletes a kept tip this long after it was archived. */
const RESTORE_WINDOW_MS = RESTORE_WINDOW_DAYS * 86_400_000;
/** Archive refs the expiry pass reads in one alarm turn (archiveExpiryPage): local SQL only. */
const ARCHIVE_EXPIRY_PAGE = 500;
/** `refs/archive/<ref>/<yyyymmddThhmmssZ>[-n]`: the time the tip was archived. */
const ARCHIVED_AT = /\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-\d+)?$/;
/**
 * The orphan sweep (orphanPage): a pack in R2 that no row names is deleted once it's older than
 * this (`ORPHAN_AGE_MS` shortens it in tests), well past any push or merge still on its way to
 * the list. A pass runs twice this long after the work that marks it due.
 */
const ORPHAN_AGE_MS = 24 * 3600_000;

/**
 * Ref updates in one push past which only the default branch and the first ones get events:
 * GitHub's (it creates none past 5,000 branches). Each is a row in the outbox, which sends them
 * in bounded turns; the pusher is told of any past it (PushUnsaid).
 */
export const MAX_PUSH_EVENTS = 5000;
/** As GitHub: a push of more tags than this creates no events for its tags. */
export const MAX_PUSH_TAG_EVENTS = 3;
/**
 * Refs of one push whose push events start workflow runs, at most (the default branch always
 * among them): the rest get their events, marked `workflows_skipped` (ci/trigger.ts), so one
 * push never queues thousands of runs. The pusher is told (PushUnsaid).
 */
export const MAX_PUSH_WORKFLOWS = 20;

/** Refs of one push, past `quiet`, whose events start no workflow runs: past the first MAX_PUSH_WORKFLOWS. */
export function runlessRefs(
  updates: { ref: string }[],
  head: string | undefined,
  quiet: Set<string>,
): Set<string> {
  const out = new Set<string>();
  const isDefault = (ref: string) =>
    ref === (head ?? "refs/heads/main") ||
    (head === undefined && ref === "refs/heads/master");
  let left = MAX_PUSH_WORKFLOWS;
  for (const u of updates) {
    if (isDefault(u.ref) || quiet.has(u.ref)) continue;
    if (left > 0) left--;
    else out.add(u.ref);
  }
  return out;
}

/**
 * The refs of one push that get no events (push, create, delete; so no webhooks, workflows or
 * feed entries): every tag when it carries more than MAX_PUSH_TAG_EVENTS, and every other ref past
 * the first MAX_PUSH_EVENTS. The default branch always gets its events (search indexes it). Each
 * ref still updates and is in the ref log. Bounds what one push fans out to (hardening.md M2).
 */
export function quietRefs(
  updates: { ref: string }[],
  head: string | undefined,
): Set<string> {
  const quiet = new Set<string>();
  const isDefault = (ref: string) =>
    ref === (head ?? "refs/heads/main") ||
    (head === undefined && ref === "refs/heads/master");
  const tags = updates.filter((u) => u.ref.startsWith("refs/tags/")).length;
  let left = MAX_PUSH_EVENTS;
  for (const u of updates) {
    if (isDefault(u.ref)) continue;
    if (u.ref.startsWith("refs/tags/") && tags > MAX_PUSH_TAG_EVENTS)
      quiet.add(u.ref);
    else if (left > 0) left--;
    else quiet.add(u.ref);
  }
  return quiet;
}

/**
 * What a push didn't do for some of its refs, for the pusher's `remote:` lines (git.ts): refs
 * that got no events (tags past MAX_PUSH_TAG_EVENTS, other refs past MAX_PUSH_EVENTS), and
 * branches whose changed paths weren't all read (past the engine's 200 a tip, or past its 21
 * tips a push), so overlap notices and watches may miss what they changed.
 */
export interface PushUnsaid {
  tags: number;
  refs: number;
  /** Refs that got events but whose pushes start no workflow runs (past MAX_PUSH_WORKFLOWS). */
  runs: number;
  unchecked: number;
}

/** The pusher's `remote:` lines for what a push didn't do (git.ts), none when it did it all. */
export function unsaidLines(u: PushUnsaid): string[] {
  const n = (k: number, one: string, many: string) =>
    `${k} ${k === 1 ? one : many}`;
  return [
    ...(u.tags > 0
      ? [
          `githost: ${n(u.tags, "tag", "tags")} in this push got no events (no webhooks, workflows or feed entries): as on GitHub, a push of more than ${MAX_PUSH_TAG_EVENTS} tags creates none for its tags. Push at most ${MAX_PUSH_TAG_EVENTS} at a time to have them.`,
        ]
      : []),
    ...(u.refs > 0
      ? [
          `githost: ${n(u.refs, "ref", "refs")} past the first ${MAX_PUSH_EVENTS.toLocaleString("en-US")} in this push got no events (no webhooks, workflows or feed entries). Push them in smaller groups to have them.`,
        ]
      : []),
    ...(u.runs > 0
      ? [
          `githost: ${n(u.runs, "ref", "refs")} in this push got events but start no workflow runs: githost starts runs for at most ${MAX_PUSH_WORKFLOWS} refs a push. Push them in smaller groups, or dispatch the workflows, to run them.`,
        ]
      : []),
    ...(u.unchecked > 0
      ? [
          `githost: ${n(u.unchecked, "branch", "branches")} changed more paths than githost reads for one push (200 a branch, 21 branches a push): overlap notices and path watches may miss what ${u.unchecked === 1 ? "it" : "they"} changed.`,
        ]
      : []),
  ];
}

/** What access() may also answer, saving the request a second call (git: receive-pack's pushStart(), info/refs' advertisement). */
export interface AccessAlso {
  push?: boolean | undefined;
  advertisement?: { service: string; capabilities: string[] } | undefined;
}

export interface AccessAnswer {
  part: RepoPolicyPart | null;
  owner: OwnerView | null;
  cached: boolean;
  push?: PushStart;
  advertisement?: ReadableStream<Uint8Array>;
}

/** What a push needs first: the live packs and the default branch's tip (one indexed read). */
export interface PushStart {
  packs: PackRow[];
  head: { ref: string; oid: string } | null;
  /** Push hooks (src/pushhooks/): the default branch's registration; absent: none. */
  hooks?: Registration | undefined;
}

/** How long a Repo DO trusts the owner's view of a subject (API.md: membership changes take effect within it). */
export const OWNER_FACTS_MS = 60_000;
/** Subjects whose owner view one Repo DO keeps (memory only; the oldest goes first). */
export const OWNER_FACTS_MAX = 1000;

/** The most direct collaborators, and team grants, the repository's GET (/api/repos/:repo) lists; the rest page through /api/v3. */
export const LISTED_GRANTS = 500;

/** Plans (M6): how long an upload in progress counts toward storage (the CI cache's own stale window). */
const STALE_RESERVATION_MS = 6 * 3600_000;

/** Where a path check reads a pull request's changed paths from (Repo.mergeSource). */
export interface MergeSource {
  key: string;
  packs: string[];
  tip: string | null;
  head: string;
  toDefault: boolean;
}

export class Repo extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    // Explicit construction (src/construct.ts): a repository is made by initRepo or initFork, and
    // a fork network's ledger by its first borrowPacks; a made-up name answers as absent.
    budgetEntryPoints(this, CEILINGS.Repo, {
      constructs: ["construct", "initRepo", "initFork", "borrowPacks"],
      // What a repository nobody created answers. A queue message or a session goal can name one;
      // a consumer reads "nothing there" rather than retrying a 404 forever.
      absent: (m) => {
        switch (m) {
          case "access":
            return { part: null, owner: null, cached: false };
          case "event":
            return undefined;
          // The acceptance log of an unknown repository: its route answers {"error":"not found"}.
          case "logIfExists":
            return null;
          case "forkPullInfo":
            return null;
          case "stateFor":
            return { refs: [], head: null, packs: [], key: null };
          case "collab":
            return { error: "not found", status: 404 };
          case "hookTargets":
            return {};
          case "transcriptsConfig":
            return { keep: true, days: null };
          default:
            return absentAnswer("Repo", m);
        }
      },
    });
  }

  // ---- point-in-time recovery (src/pitr.ts): an administrator's, through /api/admin/pitr ----

  /** Have the next session start at `to` (a time or a bookmark); the bookmark that undoes it. */
  pitr(to: PitrTarget): Promise<PitrResult> {
    return pitrPrepare(this.ctx.storage, to);
  }
  /** End this session, so the next request opens the recovered state. The caller sees an error. */
  restart(): void {
    this.ctx.abort("point-in-time recovery");
  }
  /**
   * After a recovery: tell the index the repository's state afresh, and report the packs its refs
   * need that R2 no longer has (a repack after the recovered moment, plus 15 minutes, deleted
   * them). One R2 list per storage key the packs are under (the repository's own, and a fork's
   * parents'), at most 4; `missing` is null if there were more, unchecked.
   */
  async recovered(): Promise<{ packs: number; missing: string[] | null }> {
    const packs = this.sql
      .exec<{ key: string }>("SELECT key FROM packs")
      .toArray()
      .map((p) => p.key);
    const prefixes = [
      ...new Set(packs.map((k) => packKey(k).replace(/[^/]*$/, ""))),
    ];
    let missing: string[] | null = null;
    if (prefixes.length <= 4) {
      const have = new Set<string>();
      for (const prefix of prefixes)
        for (const o of (await this.env.packs.list({ prefix, limit: 1000 }))
          .objects)
          have.add(o.key);
      missing = packs.filter((k) => !have.has(packKey(k)));
    }
    touchState(this.sql);
    await this.flush();
    return { packs: packs.length, missing };
  }

  private sql: SqlStorage;
  /**
   * The owner's view per subject, `owner\nlogin` → the answer (or the call in flight, which
   * concurrent misses share) and when it was asked (ownerFacts).
   */
  private facts = new Map<
    string,
    { view: Promise<OwnerView | null>; at: number; settled: boolean }
  >();
  private rel: ReleaseStore;
  private outbox!: Outbox;

  /** This instance's start: `version()` never repeats across restarts. */
  private readonly boot = crypto.randomUUID().slice(0, 8);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.rel = new ReleaseStore(this.sql);
    if (startGuarded(this, ctx.storage)) this.schema();
  }

  /** Construct this DO (src/construct.ts): its schema, once. The creating calls start with it. */
  construct(): void {
    if (!isUnbuilt(this)) return;
    this.schema();
    markBuilt(this);
  }

  /** Bring the storage to this code's schema (repo/schema.ts): at start, and again after deleteRepo empties it. */
  private schema(): void {
    applyAspectMigrations(this.ctx.storage, REPO_MIGRATIONS);
    markSchemaReady(this.sql);
    // A snapshot open across an upgrade keeps its old triggers: install this code's instead.
    this.ctx.storage.transactionSync(() =>
      exp.refreshSnapshotTriggers(this.sql),
    );
    this.outbox = new Outbox({
      sql: this.sql,
      queue: this.env.EVENTS,
      storage: this.ctx.storage,
      // GET /repos/:o/:r/events reads the newest of them, for up to 90 days (events/emit.ts).
      keepNewest: REPO_EVENTS_MAX,
      state: () => this.indexState(),
      involved: (numbers: number[]) =>
        involveChanged(this.sql, involvedOf(this.sql, numbers)),
      involvedSent: (items: Involved[]) => involveSent(this.sql, items),
    });
  }

  /** What the issue and pull request stores (issues/, pulls/) need from the DO. */
  private get db(): pulls.PullDb {
    return {
      sql: this.sql,
      emit: (a, type, data, at) => this.emit(a, type, data, at),
      cur: (ref) => this.cur(ref),
      apply: (a, u, reason, now) => this.apply(a, u, reason, now),
    };
  }

  /** Run a store change in one transaction (with its events), then flush to the index. */
  private async tx<T>(
    fn: (db: pulls.PullDb, now: number) => T,
  ): Promise<Result<T>> {
    let out: Result<T>;
    try {
      out = {
        ok: this.ctx.storage.transactionSync(() => fn(this.db, Date.now())),
      };
    } catch (e) {
      if (!(e instanceof StoreError)) throw e;
      return { error: e.message, status: e.status };
    }
    // A merge's watch, or a refs/for push's paths, for the index step (overlap/store.ts).
    if (ov.due(this.sql) || wt.due(this.sql))
      await retainBy(this.ctx.storage, "overlap", Date.now());
    await this.flush();
    return out;
  }

  // ---- access (platform: repo/access.ts) ----

  /**
   * The id this repository was created with, or undefined if it hasn't been: the directory's sweep
   * (src/directory/sweep.ts) settles a create whose request ended after initRepo, and releases one
   * that ended before it.
   */
  async createdId(): Promise<number | undefined> {
    if (readMeta(this.sql) === undefined) return undefined;
    return repoIdentity(this.sql)?.id;
  }

  /** Create the repository: its access table, and the names it goes by. False if it exists. */
  async initRepo(
    m: RepoMeta,
    handle: string,
    collaborators: Collaborator[],
    by: Actor,
  ): Promise<boolean> {
    this.construct();
    const ok = this.ctx.storage.transactionSync(() => {
      if (!initAccess(this.sql, m, collaborators)) return false;
      this.setMeta("name", handle);
      this.setMeta("key", storageKey(m.id));
      const full_name = `${m.owner}/${m.name}`;
      setRepoIdentity(this.sql, {
        full_name,
        id: m.id,
        visibility: m.visibility,
        ...(m.tenant !== undefined ? { tenant: m.tenant } : {}),
      });
      // Owners who are accounts (not organizations) administer their repositories.
      const owner =
        m.ownerType === "Organization"
          ? []
          : [{ login: m.owner, role: "admin", refs: null }];
      this.emit(
        { ...by, repo: handle },
        "repository",
        {
          repository: {
            id: m.id,
            name: m.name,
            full_name,
            owner: { login: m.owner, type: m.ownerType },
            private: m.visibility === "private",
            visibility: m.visibility,
          },
          collaborators: [
            ...owner,
            ...collaborators.map((c) => ({
              login: c.login,
              role: c.role,
              refs: c.refs,
              paths: c.paths,
            })),
          ],
        },
        Date.now(),
        { action: "created" },
      );
      return true;
    });
    if (ok) await this.flush();
    return ok;
  }

  /** Keep the owner's account id (the lazy backfill for repositories from before it was kept). */
  setOwnerId(id: number): void {
    setOwnerId(this.sql, id);
  }

  /** The access table as `login` needs it for can() (null: no such repository). */
  /**
   * authorize()'s call. With `job` (a job token): also whether that job is still running here,
   * and with a meter (api/v3, api/graphql), the job's rate limit charged in this same call
   * (accounts/ratelimit.ts: per job, `limits.job` a window; no secondary limit).
   */
  policy(
    login: string | null,
    job?: { run: number; job: number; att: number },
    meter: Meter | null = null,
    chain: string[] = [],
  ): RepoPolicyPart | null {
    const p = policyFor(this.sql, login, chain);
    if (p === null) return null;
    if (job !== undefined)
      p.jobLive = jobLive(this.sql, job.run, job.job, job.att);
    if (job !== undefined && meter !== null && p.jobLive === true)
      p.rate = this.rated(() =>
        charge(this.sql, {
          limits: limitsOf(this.env),
          caps: null,
          tokenId: null,
          meter,
          prefix: jobRateKey(job),
          secondary: false,
          jobLimit: limitsOf(this.env).job,
        }),
      );
    // Each protected pattern's rule, as far as can() and the push hook need it (pulls/protection.ts).
    return {
      ...p,
      protection: protectionSummary(listRules(this.sql, p.protected)),
    };
  }

  /**
   * The access table's answer for `login` and the owner's view of them (org membership, teams,
   * base role, bot owner), in one call: what authorize() needs for an account. The policy's
   * `teams` holds the grants of the teams the view names (theirs and their chain's), read here by
   * team id once the view is known; the table's other team grants aren't read. The view comes
   * from this DO's cache when it's at most OWNER_FACTS_MS old, else from one call to the owner's
   * Account DO, made here rather than by the request (program reads.md, "org facts"). A busy
   * owner is then asked at most once a minute per repository and subject, not once a request.
   * `fresh` skips the cache: authorize() re-asks so once on a refusal, so a member added seconds
   * ago isn't refused. Revocation is the caller's own Account DO's (verify), never cached here.
   */
  async access(
    login: string | null,
    fresh = false,
    also: AccessAlso = {},
    chain: string[] = [],
  ): Promise<AccessAnswer> {
    // V2: an agent's ancestors (≤ 8): their direct grants here, and their memberships in the
    // owner's view (the same one call, cached with the subject's), which cap its role.
    if (login === null) chain = [];
    chain = chain.slice(0, 8);
    const part = this.policy(login, undefined, undefined, chain);
    // What the request does next, in the same call (git's info/refs and receive-pack): the
    // caller drops it if it refuses. Never built for an anonymous caller of a private repository,
    // whom nothing here could serve.
    const extra: Pick<AccessAnswer, "push" | "advertisement"> = {};
    if (part !== null && (login !== null || part.visibility === "public")) {
      if (also.push === true) extra.push = this.pushStart();
      if (also.advertisement !== undefined)
        extra.advertisement = this.advertisement(also.advertisement);
    }
    if (part === null || login === null)
      return { part, owner: null, cached: false, ...extra };
    const { view, cached } = await this.ownerFacts(
      part.owner,
      login,
      fresh,
      chain,
    );
    return {
      part: { ...part, teams: teamGrants(this.sql, viewTeams(view)) },
      owner: view,
      cached,
      ...extra,
    };
  }

  /** The owner's view of `login`, cached per subject for OWNER_FACTS_MS (access(), and search's subjectHere). */
  async ownerFacts(
    owner: string,
    login: string,
    fresh = false,
    chain: string[] = [],
  ): Promise<{ view: OwnerView | null; cached: boolean }> {
    // The chain is part of the key: an agent's is fixed, but adoption (V2-2) re-stores it.
    const key = `${owner.toLowerCase()}\n${login.toLowerCase()}${chain.length > 0 ? `\n${chain.join(",").toLowerCase()}` : ""}`;
    const hit = this.facts.get(key);
    const now = Date.now();
    // A call in flight is as fresh as it gets: join it, whether or not `fresh` was asked. A hot
    // repository's burst after expiry then sends the owner one call, not one per request.
    if (hit !== undefined && !hit.settled)
      return { view: await hit.view, cached: false };
    if (!fresh && hit !== undefined && now - hit.at < OWNER_FACTS_MS)
      return { view: await hit.view, cached: true };
    const entry = {
      view: accountStubByLogin(this.env, owner).ownerView(login, chain),
      at: now,
      settled: false,
    };
    this.facts.delete(key);
    const oldest = this.facts.keys().next();
    if (this.facts.size >= OWNER_FACTS_MAX && oldest.done !== true)
      this.facts.delete(oldest.value);
    this.facts.set(key, entry);
    try {
      const view = await entry.view;
      entry.settled = true;
      return { view, cached: false };
    } catch (e) {
      // A failed call isn't an answer: the next request asks again.
      if (this.facts.get(key) === entry) this.facts.delete(key);
      throw e;
    }
  }

  /** The repository's access meta (owner, name, visibility, protected patterns); null: no such repository. */
  accessInfo(): RepoMeta | null {
    return readMeta(this.sql) ?? null;
  }

  /**
   * A page of the direct collaborators, by login: `limit` after the login `after` ("" from the
   * first), skipping `offset` (repo/access.ts collaboratorsAfter). Ask one past the page to learn
   * whether there's more.
   */
  collaboratorPage(after: string, limit: number, offset = 0): Collaborator[] {
    return collaboratorsAfter(this.sql, after, limit, offset);
  }

  /** collaboratorPage and how many direct collaborators there are, in one call. */
  collaboratorPageCounted(
    after: string,
    limit: number,
  ): { rows: Collaborator[]; total: number } {
    return {
      rows: collaboratorsAfter(this.sql, after, limit),
      total: collaboratorCount(this.sql),
    };
  }

  /** A page of the team grants, by slug, as collaboratorPage pages collaborators. */
  teamGrantPage(after: string, limit: number, offset = 0): TeamGrant[] {
    return teamGrantsAfter(this.sql, after, limit, offset);
  }

  /** Those of `logins` who may be assigned or requested as reviewers here: the direct collaborators among them (one indexed read). */
  assignable(logins: readonly string[]): { login: string; kind: Kind }[] {
    return collaboratorsNamed(this.sql, logins).map((c) => ({
      login: c.login,
      kind: kindOf(c.type),
    }));
  }

  /**
   * `GET /assignees`' page of the direct collaborators, by login (`limit` from `offset`), how many
   * there are, and whether `login` is one of them (the caller is assignable either way).
   */
  assignees(
    login: string,
    offset: number,
    limit: number,
    q = "",
  ): { page: { login: string; kind: Kind }[]; total: number; listed: boolean } {
    return {
      page: collaboratorsAfter(this.sql, "", limit, offset, q).map((c) => ({
        login: c.login,
        kind: kindOf(c.type),
      })),
      total: collaboratorCount(this.sql, q),
      listed: login !== "" && collaboratorsNamed(this.sql, [login]).length > 0,
    };
  }

  /**
   * The repository's access meta, the first LISTED_GRANTS of its direct collaborators and team
   * grants when `people` (whether there are more, `grantsMore`/`teamsMore`), and with `warnings`
   * the owner's plan warnings as last cached here (setPlanWarnings), and its description: one call
   * for the repository's GET.
   */
  async accessInfoWith(
    warnings: boolean,
    people: boolean,
  ): Promise<{
    info: RepoMeta | null;
    grants: Collaborator[];
    grantsMore: boolean;
    teams: TeamGrant[];
    teamsMore: boolean;
    planWarnings: PlanWarningRow[];
    record: boolean;
    description: string | null;
  }> {
    const v =
      warnings && plansOn(this.env) ? this.meta("plans_warnings") : undefined;
    // A repository with branches from before records: its first read starts its first compute.
    if (record.recordFirst(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    // One past the listed, to say whether there are more.
    const grants = people
      ? collaboratorsAfter(this.sql, "", LISTED_GRANTS + 1)
      : [];
    const teams = people
      ? teamGrantsAfter(this.sql, "", LISTED_GRANTS + 1)
      : [];
    // `record`: the repository has a record summary (.githost/; repo/record.ts), for the Record tab.
    return {
      info: readMeta(this.sql) ?? null,
      grants: grants.slice(0, LISTED_GRANTS),
      grantsMore: grants.length > LISTED_GRANTS,
      teams: teams.slice(0, LISTED_GRANTS),
      teamsMore: teams.length > LISTED_GRANTS,
      // setPlanWarnings stores none as "".
      planWarnings: v === undefined || v === "" ? [] : planWarningsOf(v),
      record: record.hasRecord(this.sql),
      // The repository's settings (PATCH /repos/:o/:r), for the Overview without a v3 call.
      description: this.meta("description") ?? null,
    };
  }

  // Each access change appends its event (MODEL.md §5) in the same transaction, then flushes.

  /** An access change and its event, in one transaction; then the outbox. */
  private async accessChange<T>(
    by: Actor,
    fn: () => T,
    ev: (out: T) => AccessEvent | null,
  ): Promise<T> {
    return (await this.accessChangeAt(by, fn, ev)).out;
  }

  /** accessChange, with its event's seq (null when the change made none). */
  private async accessChangeAt<T>(
    by: Actor,
    fn: () => T,
    ev: (out: T) => AccessEvent | null,
  ): Promise<{ out: T; seq: number | null }> {
    const done = this.ctx.storage.transactionSync(() => {
      const out = fn();
      const e = ev(out);
      const seq =
        e === null
          ? null
          : this.emit(
              { ...by, repo: this.meta("name") ?? by.repo },
              e.type,
              e.payload,
              Date.now(),
              { action: e.action === "" ? null : e.action },
            );
      return { out, seq };
    });
    await this.flush();
    return done;
  }

  /** `restore`: an administrator's restore of a backup (PUT /api/admin/repos/:repo/grants/:login); its event says so. */
  setCollaborator(
    c: Collaborator,
    by: Actor,
    restore = false,
  ): Promise<Role | null> {
    return this.accessChange(
      by,
      () => setCollaborator(this.sql, c),
      (prev) => ({
        type: "member",
        action: prev !== null ? "edited" : "added",
        payload: {
          member: { login: c.login, type: c.type },
          role: c.role,
          refs: c.refs,
          paths: c.paths,
          changes: { permission: { from: prev, to: c.role } },
          ...(restore ? { restore: true } : {}),
        },
      }),
    );
  }

  /**
   * A page of this repository's access as its tenant keeps a copy of it (tenant.ts resyncRepo): its
   * collaborators by lowercased login, or its team grants by team id, after `after`, with its
   * identity, as of `seq`, its last event seq. Null before it has an identity. Local SQL only.
   */
  accessPage(
    kind: "collaborators" | "teams",
    after: string,
    limit: number,
  ): {
    id: number | undefined;
    full_name: string;
    visibility: "private" | "public";
    seq: number;
    rows: { key: string; role: string; refs: string | null }[];
    done: boolean;
  } | null {
    const repo = repoIdentity(this.sql);
    if (repo === undefined) return null;
    const n = Math.max(1, Math.min(limit, ACCESS_PAGE_MAX));
    const rows =
      kind === "collaborators"
        ? this.sql
            .exec<{ key: string; role: string; refs: string | null }>(
              "SELECT login_lc AS key, role, refs FROM collaborators WHERE login_lc > ? ORDER BY login_lc LIMIT ?",
              after,
              n + 1,
            )
            .toArray()
        : this.sql
            .exec<{ key: number; role: string }>(
              "SELECT team_id AS key, role FROM team_grants WHERE team_id IS NOT NULL AND team_id > ? ORDER BY team_id LIMIT ?",
              after === "" ? -1 : Number(after),
              n + 1,
            )
            .toArray()
            .map((r) => ({ key: String(r.key), role: r.role, refs: null }));
    return {
      id: repo.id,
      full_name: repo.full_name,
      visibility: repo.visibility,
      seq: lastSeq(this.sql),
      rows: rows.slice(0, n),
      done: rows.length <= n,
    };
  }

  /**
   * Remove a direct collaborator: the role they held and the seq of the `member removed` event
   * (events/tenant-reads.ts hideRemoved applies it to their home's index at once), or null when
   * they weren't one.
   */
  async removeCollaborator(
    login: string,
    by: Actor,
  ): Promise<{ role: Role; seq: number } | null> {
    const { out, seq } = await this.accessChangeAt(
      by,
      () => removeCollaborator(this.sql, login),
      (prev) =>
        prev !== null
          ? {
              type: "member",
              action: "removed",
              payload: { member: { login }, role: null, refs: null },
            }
          : null,
    );
    return out === null || seq === null ? null : { role: out, seq };
  }

  /**
   * Invite a collaborator (threat review H6): someone who already holds the role or more is
   * changed at once (its `member` event); anyone else gets a pending invitation, which grants
   * nothing until they accept it. `invitationId` is the new invitation's id, when one is made.
   */
  inviteCollaborator(
    c: Collaborator & { id: number; owner?: string | null },
    by: Actor,
    invitationId: number,
  ): Promise<InviteOutcome> {
    const inviter = { login: by.name, id: by.id ?? null };
    return this.accessChange(
      by,
      () => invite(this.sql, c, inviter, Date.now(), () => invitationId),
      (out) =>
        "added" in out
          ? {
              type: "member",
              action: out.added !== null ? "edited" : "added",
              payload: {
                member: { login: c.login, type: c.type },
                role: c.role,
                refs: c.refs,
                paths: c.paths,
                changes: { permission: { from: out.added, to: c.role } },
              },
            }
          : null,
    );
  }

  /** Pending invitations (GET /repos/:o/:r/invitations). */
  invitations(): Invitation[] {
    return invitations(this.sql, Date.now());
  }

  /** Cancel an invitation (an admin) or decline it (`accountId`: only the invitee's own). The dropped invitation, or null. */
  removeInvitation(id: number, accountId?: number): Invitation | null {
    return dropInvitation(this.sql, id, accountId);
  }

  /**
   * The invitee accepts invitation `id`: it becomes their collaborator row and its `member added`
   * event, by them. Null if it isn't theirs, or has expired.
   */
  acceptInvitation(
    id: number,
    accountId: number,
    by: Actor,
  ): Promise<Invitation | null> {
    return this.accessChange(
      by,
      () => {
        const inv = dropInvitation(this.sql, id, accountId);
        if (inv === null || inv.expiresAt <= Date.now()) return null;
        setCollaborator(this.sql, {
          login: inv.login,
          type: inv.type,
          role: inv.role,
          refs: inv.refs,
          paths: inv.paths,
          id: inv.accountId,
        });
        return inv;
      },
      (inv) =>
        inv !== null
          ? {
              type: "member",
              action: "added",
              payload: {
                member: { login: inv.login, type: inv.type },
                role: inv.role,
                refs: inv.refs,
                paths: inv.paths,
                changes: { permission: { from: null, to: inv.role } },
                inviter: { login: inv.inviter, id: inv.inviterId },
              },
            }
          : null,
    );
  }

  /** `teamId`: the org's never-reused id for the team (Account DO teams.tid); can() matches by it. */
  setTeamGrant(
    slug: string,
    role: Role | null,
    by: Actor,
    teamId: number | null = null,
  ): Promise<void> {
    // GitHub's `team` event: added_to_repository, edited (a new permission) or removed_from_repository.
    // A recreated slug is a new team (a new id): its grant is an addition, not an edit.
    return this.accessChange(
      by,
      () => {
        const prev =
          this.sql
            .exec<{ role: Role; team_id: number | null }>(
              "SELECT role, team_id FROM team_grants WHERE slug = ?",
              slug,
            )
            .toArray()[0] ?? null;
        setTeamGrant(this.sql, slug, role, teamId);
        return prev;
      },
      (prev) => {
        const repository = {
          full_name: this.meta("full_name") ?? this.meta("name"),
        };
        if (role === null)
          return prev !== null
            ? {
                type: "team",
                action: "removed_from_repository",
                payload: {
                  team: { id: prev.team_id ?? teamId, slug },
                  repository,
                },
              }
            : null;
        const same = prev !== null && prev.team_id === teamId;
        if (same && prev.role === role) return null;
        return {
          type: "team",
          action: same ? "edited" : "added_to_repository",
          payload: {
            team: { id: teamId, slug },
            repository,
            permission: role,
            ...(same ? { changes: { permission: { from: prev.role } } } : {}),
          },
        };
      },
    ).then(() => undefined);
  }

  // ---- branch protection rules (collab: pulls/protection.ts) ----

  /** Every protected pattern with its rule (migrated: today's behaviour, if never configured). */
  protectionRules(): StoredRule[] {
    return listRules(this.sql, readMeta(this.sql)?.protected ?? []);
  }

  /** Write one pattern's rule (null: unprotect it), keeping `protected` in step; one event. */
  async setProtectionRule(
    a: Actor,
    pattern: string,
    rule: Rule | null,
  ): Promise<Result<StoredRule | null>> {
    const now = Date.now();
    try {
      const out = this.ctx.storage.transactionSync(() => {
        const before = readMeta(this.sql)?.protected;
        if (before === undefined)
          throw new StoreError(404, "repository not found");
        const had = listRules(this.sql, before).find(
          (r) => normalizePattern(r.pattern) === normalizePattern(pattern),
        );
        if (rule === null && had === undefined)
          throw new StoreError(404, "Branch not protected");
        if (rule !== null && had === undefined && before.length >= MAX_RULES)
          throw new StoreError(422, `at most ${MAX_RULES} protected patterns`);
        const after = putRule(this.sql, before, pattern, rule, a.name, now);
        setProtected(this.sql, after);
        // Required checks may have changed: open pull requests recompute checks and waitingOn on the next flush.
        this.sql.exec(
          "UPDATE reviews SET dirty = dirty + 1 WHERE state NOT IN ('merged', 'closed')",
        );
        automerge.autoMergeDueWhere(
          this.sql,
          "all",
          now,
          actorOf(a.name, a.kind, a.id ?? null),
        );
        // A merge queue taken off a rule clears it; one changed may start or land something.
        for (const base of queue.queuedBases(this.sql))
          queue.tick(this.db, base, now);
        const s =
          rule === null
            ? null
            : (listRules(this.sql, after).find(
                (r) =>
                  normalizePattern(r.pattern) === normalizePattern(pattern),
              ) ??
              issues.refuse(500, `the rule for ${pattern} wasn't written`));
        // GitHub's branch_protection_rule event, attributed to the caller.
        this.emit(
          { ...a, repo: this.meta("name") ?? a.repo },
          "branch_protection_rule",
          {
            action:
              rule === null
                ? "deleted"
                : had !== undefined
                  ? "edited"
                  : "created",
            rule: { pattern: had?.pattern ?? pattern, ...(rule ?? {}) },
          },
          now,
        );
        return s;
      });
      await this.flush();
      return { ok: out };
    } catch (e) {
      if (e instanceof StoreError)
        return { error: e.message, status: e.status };
      throw e;
    }
  }

  setProtected(patterns: string[], by: Actor): Promise<void> {
    return this.accessChange(
      by,
      () => {
        setProtected(this.sql, patterns);
        // Rules (pulls/protection.ts) of patterns no longer protected go with them.
        pruneRules(this.sql, patterns);
      },
      () => ({
        type: "branch_protection_rule",
        action: patterns.length > 0 ? "edited" : "deleted",
        payload: { rule: { patterns } },
      }),
    );
  }

  /**
   * Set the visibility. A fork of a private repository can't be made public (forks/visibility.ts):
   * the check lives here so that no route can skip it (rev-git found the legacy PATCH without it).
   */
  async setVisibility(
    v: "private" | "public",
    by: Actor,
  ): Promise<"ok" | "fork-of-private"> {
    if (v === "public" && !(await mayGoPublic(this.env, this.forkInfo())))
      return "fork-of-private";
    await this.accessChange(
      by,
      () => {
        setVisibility(this.sql, v);
        const id = repoIdentity(this.sql);
        if (id !== undefined)
          setRepoIdentity(this.sql, { ...id, visibility: v });
        // The directory keeps search facts for public repositories only: one turned public needs
        // them all again, so the next state message carries them whole (registryFacts).
        this.setMeta("registry_sent", "null");
        touchState(this.sql);
      },
      () => ({
        type: "repository",
        action: v === "public" ? "publicized" : "privatized",
        payload: { repository: { visibility: v, private: v === "private" } },
      }),
    );
    return "ok";
  }

  /**
   * Delete the repository: every row this DO holds (refs, log, packs list, issues, pulls, access)
   * and its alarm, so a repository made later under the same name starts empty (the schema is
   * made again at once). Its R2 objects (every prefix under its r<id>) are swept by the alarm
   * after the pack grace period. The engine's disk cache for r<id> stays (no eviction route
   * yet; ids are never reused, so it is only disk).
   */
  async deleteRepo(by: Actor): Promise<"ok" | "missing" | "busy"> {
    if (readMeta(this.sql) === undefined) return "missing";
    // Plans: the owner's storage stops counting this repository first, before anything
    // is announced or wiped, so a failure here leaves the repository whole and the delete
    // retryable ("busy"). While the delete runs, reportStorage holds off; if it stops short
    // (events unsent), the hold lifts and the next flush counts the repository again.
    if (!(await this.uncountStorage())) return "busy";
    // Its last event, sent before the wipe; while events remain unsent (the queue refused) the
    // wipe waits, so the index never misses one. Event seqs carry over the wipe: the index keys
    // events and access by (handle, seq), and a repository recreated under this name continues
    // the sequence rather than repeating seqs the index has already seen.
    if (repoIdentity(this.sql) !== undefined) {
      this.ctx.storage.transactionSync(() =>
        this.emit(by, "repository", { action: "deleted", ...this.forkLinks() }),
      );
      await this.flush();
      if (
        this.sql
          .exec("SELECT 1 FROM repo_events WHERE sent = 0 LIMIT 1")
          .toArray().length > 0
      ) {
        this.setMeta("plans_deleting", "");
        return "busy";
      }
    }
    const lastSeq =
      this.sql
        .exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM repo_events")
        .one().s ?? 0;
    const key = this.meta("key");
    const network = this.meta("network");
    // Its packs, live and awaiting collection (few: repack keeps the list short).
    const packs = this.sql
      .exec<{ key: string }>(
        "SELECT key FROM packs UNION SELECT key FROM pack_garbage",
      )
      .toArray()
      .map((r) => r.key);
    // Clean-up still running for an earlier repository of this name carries over.
    const sweeps = this.sql
      .exec<{ prefix: string; at: number }>("SELECT prefix, at FROM sweeps")
      .toArray();
    const releases = this.sql
      .exec<{ key: string; holder: string; network: string; at: number }>(
        "SELECT key, holder, network, at FROM pack_releases",
      )
      .toArray();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // CI makes its tables once per storage object (ci/store.ts): they went with the wipe.
    forgetSchema(this.sql);
    this.schema();
    if (lastSeq > 0)
      this.sql.exec(
        "INSERT INTO repo_events (seq, type, actor, at, payload, sent) VALUES (?, 'githost.wiped', '{}', ?, '{}', 1)",
        lastSeq,
        Date.now(),
      );
    // Once no fetch can still be reading them (the pack grace period): everything stored under
    // its id. In a fork network its packs may be other forks' too: the ledger releases them,
    // deleting only those nobody else holds; outside one, nobody else can hold them.
    const at = Date.now() + PACK_GRACE_MS;
    if (key !== undefined && network !== undefined)
      for (const k of packs)
        releases.push({ key: k, holder: key, network, at });
    // Release assets are never shared between forks (code-releases): swept either way.
    const prefixes =
      key !== undefined
        ? [
            ...(network !== undefined ? [] : [`packs/${key}/`]),
            `assets/${key}/`,
            `tmp/imports/${key}/`,
            `search/${key}/`,
            `ci/${key}/`,
            `ci/live/${key}/`,
          ]
        : [];
    for (const p of [...sweeps, ...prefixes.map((prefix) => ({ prefix, at }))])
      this.sql.exec(
        "INSERT OR REPLACE INTO sweeps (prefix, at) VALUES (?, ?)",
        p.prefix,
        p.at,
      );
    for (const r of releases)
      this.sql.exec(
        "INSERT OR REPLACE INTO pack_releases (key, holder, network, at) VALUES (?, ?, ?, ?)",
        r.key,
        r.holder,
        r.network,
        r.at,
      );
    const next = this.nextSweep();
    if (next !== null) await this.alarmBy(next);
    return "ok";
  }

  /** The acceptance log, or null if the repository doesn't exist. */
  logIfExists(): LogEntry[] | null {
    return this.sql.exec("SELECT 1 FROM access_meta").toArray().length > 0
      ? this.log()
      : null;
  }

  // ---- events ----

  /** A meta value, or undefined when it was never set. */
  private meta(k: string): string | undefined {
    return this.sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
      .toArray()[0]?.v;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, v);
  }

  private deleteMeta(k: string): void {
    this.sql.exec("DELETE FROM meta WHERE k = ?", k);
  }

  /** Append an event (inside the caller's transaction), attributed to `a`. */
  private emit(
    a: Actor,
    type: string,
    payload: Record<string, unknown>,
    at = Date.now(),
    extra: Partial<NewEvent> = {},
  ): number {
    // An actor without a repository (`repo: ""`) names none.
    if (a.repo !== "" && repoIdentity(this.sql) === undefined)
      setRepoIdentity(this.sql, {
        full_name: a.repo.includes("/") ? a.repo : `acceptance/${a.repo}`,
      });
    // The issue and pull request stores put GitHub's `action` and our `notify` in the data;
    // the envelope carries both (MODEL.md §5). Our own dotted types keep theirs in data.
    // Their subject has no url (issues/store.ts): it's the issue's or pull request's, made here.
    let {
      action,
      notify: told,
      ...rest
    } = payload as Record<string, unknown> & {
      action?: unknown;
      notify?:
        | (Omit<NotifySpec, "subject"> & {
            subject: Omit<NotifySpec["subject"], "url"> & {
              url?: string | undefined;
            };
          })
        | undefined;
    };
    if (type.includes(".") || typeof action !== "string") {
      rest = typeof action === "undefined" ? rest : { ...rest, action };
      action = undefined;
    }
    let notify: NotifySpec | undefined;
    if (told !== undefined) {
      const repo = this.meta("name") ?? a.repo;
      const kind = told.subject.type === "PullRequest" ? "pulls" : "issues";
      notify = {
        ...told,
        subject: {
          ...told.subject,
          url:
            told.subject.url ??
            `/api/v3/repos/${repo}/${kind}/${told.subject.number}`,
        },
      };
    }
    return emit(this.sql, {
      type,
      action: (action as string | undefined) ?? null,
      actor: actorOf(a.name, a.kind, a.id ?? null),
      payload: rest,
      at,
      ...(notify !== undefined ? { notify } : {}),
      ...extra,
    });
  }

  /** Queue unsent events and the index state: one sendBatch (src/events/emit.ts). */
  private async flush(): Promise<void> {
    await this.outbox.flush();
    await this.reportStorage();
    if (this.keptDue !== undefined) {
      const due = this.keptDue;
      this.keptDue = undefined;
      await retainBy(this.ctx.storage, "archive_expiry", due);
    }
    // Refs moved since the record summary was computed: compute it shortly (coalesced).
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
  }

  /**
   * Plans (src/plans): tell the owner's Account DO this repository's live pack
   * bytes when they changed since it was last told. Absolute and ordered by a seq of this DO's,
   * so reports that cross in flight settle on the latest. One call, only when PLANS is set and
   * the bytes changed; a failed report is tried again at the next flush or alarm.
   */
  /** Tell the owner this repository holds nothing (deleteRepo); false if the owner can't be told. */
  private async uncountStorage(): Promise<boolean> {
    const m = readMeta(this.sql);
    const key = this.meta("key");
    if (!plansOn(this.env) || m === undefined || key === undefined) return true;
    const seq = Number(this.meta("plans_seq") ?? 0) + 1;
    this.setMeta("plans_seq", String(seq));
    try {
      await accountStubByLogin(this.env, m.owner).setRepoStorage(
        key,
        `${m.owner}/${m.name}`,
        0,
        seq,
      );
    } catch (e) {
      console.error(
        `plans: storage release for ${key}: ${(e as Error).message}`,
      );
      return false;
    }
    this.setMeta("plans_bytes", "0");
    this.setMeta("plans_deleting", "1");
    return true;
  }

  /**
   * Everything kept for this repository, as plans count it (one figure per account, M6; the
   * retention windows are PRODUCT.md's "How long githost keeps things"): live packs, uploaded
   * release assets, ready CI artifacts and cache entries, and uploads still in progress (at their
   * declared size, so concurrent reservations count) for STALE_RESERVATION_MS. An upload abandoned
   * longer than that no longer counts. Not counted: CI logs, generated download archives (a cache),
   * records kept forever or archived to R2, packs awaiting collection, and unfinished imports
   * (staged outside `packs`). One read: four sums over this repository's own rows, only with
   * plans, when the repository flushes or its alarm runs.
   */
  private storedBytes(): number {
    const fresh = Date.now() - STALE_RESERVATION_MS;
    return (
      this.sql
        .exec<{ b: number | null }>(
          "SELECT (SELECT COALESCE(SUM(bytes), 0) FROM packs)" +
            " + (SELECT COALESCE(SUM(size), 0) FROM release_assets WHERE state = 'uploaded' OR updated_at > ?)" +
            " + (SELECT COALESCE(SUM(size), 0) FROM ci_artifacts WHERE status = 'ready' OR (status = 'uploading' AND created_at > ?))" +
            " + (SELECT COALESCE(SUM(size), 0) FROM ci_caches WHERE status = 'ready' OR (status = 'uploading' AND created_at > ?)) AS b",
          fresh,
          fresh,
          fresh,
        )
        .one().b ?? 0
    );
  }

  private async reportStorage(): Promise<void> {
    if (!plansOn(this.env)) return;
    const m = readMeta(this.sql);
    const key = this.meta("key");
    // plans_deleting: "1" while a delete holds reports off, "" once it lifts.
    if (
      m === undefined ||
      key === undefined ||
      this.meta("plans_deleting") === "1"
    )
      return;
    const bytes = this.storedBytes();
    if (this.meta("plans_bytes") === String(bytes)) return;
    const seq = Number(this.meta("plans_seq") ?? 0) + 1;
    this.setMeta("plans_seq", String(seq));
    try {
      const warnings = await accountStubByLogin(
        this.env,
        m.owner,
      ).setRepoStorage(key, `${m.owner}/${m.name}`, bytes, seq);
      if (Number(this.meta("plans_seq")) === seq)
        this.setMeta("plans_bytes", String(bytes));
      this.setPlanWarnings(warnings);
    } catch (e) {
      console.error(
        `plans: storage report for ${key}: ${(e as Error).message}`,
      );
    }
  }

  /** The summary and changed reviews the index needs, and how to clear what was sent. */
  private indexState() {
    pulls.refreshWaiting(this.sql);
    const dirty = this.sql
      .exec<{ id: number; dirty: number }>(
        "SELECT id, dirty FROM reviews WHERE dirty > 0 ORDER BY id LIMIT 50",
      )
      .toArray();
    const reviews: StateMessage["reviews"] = [];
    for (const d of dirty) {
      const r = this.indexed(d.id);
      if (r === undefined) continue;
      // The index lists reviews; their full description is on the review itself.
      const data = {
        ...r,
        description:
          r.description.length > 2000
            ? r.description.slice(0, 2000) + "…"
            : r.description,
      };
      reviews.push({
        id: r.id,
        kind: "review",
        state: r.state,
        updated_at: r.updatedAt,
        data,
      });
    }
    const summary = this.summary();
    const registry = this.registryFacts(summary);
    return {
      summary,
      reviews,
      ...(registry !== undefined ? { registry: registry.facts } : {}),
      clear: (sent: number[]) => {
        if (registry !== undefined)
          this.setMeta("registry_sent", registry.mark);
        const ids = new Set(sent);
        // Only clear what was sent, and only if it hasn't changed since.
        for (const d of dirty)
          if (ids.has(d.id))
            this.sql.exec(
              "UPDATE reviews SET dirty = 0 WHERE id = ? AND dirty = ?",
              d.id,
              d.dirty,
            );
        return (
          this.sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM reviews WHERE dirty > 0",
            )
            .one().n > 0
        );
      },
    };
  }

  /**
   * What the directory's repository search should hear (directory/facts-d1.ts repo_facts), or undefined if nothing
   * it shows changed since the last state message that carried it (meta `registry_sent`, set once
   * that message is sent): the description or default branch changed, or the last push is an hour
   * or more past the pushed_at sent. So at most one message an hour per repository carries it
   * for pushes, and the directory is asked only for those (events/queue.ts indexConsumer).
   */
  private registryFacts(
    s: RepoSummaryRow,
  ): { facts: RepoFacts; mark: string } | undefined {
    const description = s.description ?? null;
    const branch = s.head?.replace(/^refs\/heads\//, "") ?? null;
    const pushed = s.lastPush?.at ?? null;
    // The mark as stored: JSON, "null" once a change asks for the facts whole (setVisibility).
    const prev = sentMark(this.meta("registry_sent"));
    const moved =
      pushed !== null &&
      (prev === undefined ||
        prev.p === null ||
        pushed >= prev.p + PUSHED_AT_STEP_MS);
    if (
      prev !== undefined &&
      prev.d === description &&
      prev.b === branch &&
      !moved
    )
      return undefined;
    const p = moved ? pushed : (prev?.p ?? null);
    return {
      facts: { description, default_branch: branch, pushed_at: p },
      mark: JSON.stringify({ d: description, b: branch, p }),
    };
  }

  /** A page of recent events, newest first, payloads whole (GET /repos/:o/:r/events; events/emit.ts recentEvents). */
  recentEvents(
    offset: number,
    limit: number,
    skip: string[] = [],
  ): ReturnType<typeof recentEvents> {
    return recentEvents(this.sql, offset, limit, Date.now(), skip);
  }

  /** One event, payload untruncated: consumers re-fetch payloads the queue message left out. */
  event(seq: number): RepoEvent | undefined {
    return storedEvent(this.sql, seq);
  }

  /** A review as the directory indexes it. */
  private indexed(id: number): IndexedReview | undefined {
    const r = this.review(id);
    if (r === undefined) return undefined;
    const verdicts = this.sql
      .exec<{
        by: string;
        byKind: string;
        verdict: "approve" | "reject";
        revision: number;
        at: number;
      }>(
        `SELECT by, by_kind AS byKind, verdict, revision, at FROM verdicts v WHERE review = ? AND revision = ?
         AND id = (SELECT MAX(id) FROM verdicts w WHERE w.review = v.review AND w.by = v.by AND w.revision = v.revision
           AND w.verdict IN ('approve', 'reject')) ORDER BY id`,
        id,
        r.revision,
      )
      .toArray();
    const row = this.sql
      .exec<{ checked: string | null; checks: string | null; draft: number }>(
        "SELECT checked, checks, draft FROM reviews WHERE id = ?",
        id,
      )
      .one();
    const c = checkOf(row.checked);
    const tip = this.cur(r.target);
    const at = c !== undefined && c.head === r.head && c.tip === tip;
    const fresh = at && r.state !== "merged";
    const commentCount = this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM comments WHERE review = ?",
        id,
      )
      .one().n;
    return {
      ...r,
      verdicts,
      commentCount,
      draft: row.draft !== 0,
      mergeable: fresh ? c.mergeable : "unknown",
      conflicts: fresh ? c.conflicts : null,
      size: at ? c.size : null,
      ...(fresh && c.mergeable === "error" && c.failedAt !== undefined
        ? { checkFailedAt: c.failedAt }
        : {}),
      checks:
        row.checks === null ? null : (JSON.parse(row.checks) as HeadChecks),
    };
  }

  /**
   * Record a review's mergeability and size, computed for (head, tip) by the review page; or only
   * its code owners (collab's queue consumer: `c.methods` absent), kept beside what's there. Code
   * owners known for a head for the first time are asked for a review (attributed to the author).
   * `changed`, the paths merge-base(base, head)..head (the same consumer), become its overlap rows.
   */
  async noteCheck(
    id: number,
    c: Check,
    changed?: readonly string[],
  ): Promise<void> {
    const r = this.review(id);
    if (r === undefined || r.head !== c.head || this.cur(r.target) !== c.tip)
      return;
    const open = r.state !== "merged" && r.state !== "closed";
    const old = this.sql
      .exec<{ checked: string | null }>(
        "SELECT checked FROM reviews WHERE id = ?",
        id,
      )
      .one().checked;
    const prev = checkOf(old);
    const same = prev?.head === c.head && prev.tip === c.tip;
    // An owners-only note keeps the mergeability already known for this (head, tip), and the other way round.
    const ownersOnly = c.methods === undefined && same;
    const next: Check = ownersOnly ? { ...prev } : { ...c };
    // A check made on write (pulls/consumer.ts) doesn't count commits: the page's count for this head stays.
    if (!ownersOnly && c.commits === undefined && prev?.head === c.head) {
      if (prev.commits !== undefined) next.commits = prev.commits;
    }
    const owners = ownersOnly
      ? c.owners
      : (c.owners ?? (same ? prev.owners : undefined));
    if (owners !== undefined) next.owners = owners;
    else delete next.owners;
    // The pull request's own paths, merge-base(base, head)..head, replace its branch's overlap rows.
    if (changed !== undefined && open)
      ov.measure(this.sql, id, changed, Date.now());
    const measured =
      changed !== undefined && open
        ? c.head
        : prev?.head === c.head
          ? prev.measured
          : undefined;
    if (measured !== undefined) next.measured = measured;
    else delete next.measured;
    const raw = JSON.stringify(next);
    const n = this.sql.exec(
      "UPDATE reviews SET checked = ?, dirty = dirty + 1 WHERE id = ? AND (checked IS NULL OR checked != ?)",
      raw,
      id,
      raw,
    ).rowsWritten;
    // Stored checks say "no owners" with null or by leaving the key out.
    const nextOwners = next.owners ?? undefined;
    const hadOwners =
      prev?.head === c.head && (prev.owners ?? undefined) !== undefined;
    if (nextOwners !== undefined && !hadOwners && open) {
      const want = ownersToRequest(
        nextOwners,
        r.author,
        pulls.requestedReviewers(this.sql, id).map((x) => x.login),
      );
      // Only owners who can review: direct collaborators with write access or more.
      const who =
        want.length > 0
          ? this.sql
              .exec<{ login: string; type: string }>(
                `SELECT login, type FROM collaborators WHERE role IN ('write', 'maintain', 'admin') AND login_lc IN (${want.map(() => "?").join(", ")})`,
                ...want,
              )
              .toArray()
          : [];
      const full = repoIdentity(this.sql)?.full_name;
      // As many owners as the pull request has room for (MAX_REVIEW_REQUESTS): a push never fails
      // for having more code owners than that; the rest can be asked by hand.
      const room = pulls.reviewRequestRoom(this.sql, id);
      who.splice(room);
      if (who.length > 0 && full !== undefined) {
        const author: Actor = {
          repo: parseRepo(full)?.handle ?? full,
          name: r.author,
          kind: r.authorKind,
        };
        await this.tx((db, now) =>
          pulls.requestReviewers(
            db,
            author,
            id,
            who.map((w) => ({ login: w.login, kind: kindOf(w.type) })),
            false,
            now,
          ),
        );
      }
    }
    if (n > 0) {
      touchState(this.sql);
      await this.flush();
    }
  }

  /** CI's state (runs, jobs, checks, statuses, secrets): one delegating method into ci/store.ts. */
  async ci(op: string, args: Record<string, unknown>): Promise<Json> {
    const out = await ciOp(this.ctx.storage, this.env, op, args);
    await this.flush();
    // A job or check run that completes now has its log expire a window from now; a shorter
    // window may make older ones due at once (ci/retention.ts).
    if (op === "setLogRetention")
      await retainBy(this.ctx.storage, "ci_logs", Date.now());
    else if (
      op === "jobUpdate" ||
      op === "createCheck" ||
      op === "updateCheck"
    ) {
      await retainBy(
        this.ctx.storage,
        "ci_logs",
        Date.now() + retentionDays(this.sql) * 86_400_000,
      );
      await retainBy(
        this.ctx.storage,
        "ci_archive",
        Date.now() + ARCHIVE_AFTER_MS,
      );
    }
    await this.flushCiCharges();
    return out;
  }

  /**
   * Plans: the owner's warnings (past 80% of storage or CI minutes), as the owner's Account DO
   * last answered this repository. Shown to its administrators in the repository's header, from
   * what the page already reads: never a call to the owner's DO on a read.
   */
  private setPlanWarnings(w: readonly Warning[]): void {
    const v =
      w.length > 0
        ? JSON.stringify(
            w.map((x) => ({
              code: x.code,
              level: x.level,
              plan: x.planLabel,
              included: x.included,
              refused_at: x.refusedAt,
              message: x.message,
            })),
          )
        : "";
    if ((this.meta("plans_warnings") ?? "") !== v)
      this.setMeta("plans_warnings", v);
  }

  /** Plans: CI minutes recorded here go to the owner's Account DO (plans-ci.ts); retried by the alarm. */
  private async flushCiCharges(): Promise<void> {
    if (!plansOn(this.env)) return;
    const r = await PlansCi.flush(
      this.sql,
      this.env,
      readMeta(this.sql)?.owner ?? null,
    );
    if (r.warnings !== null) this.setPlanWarnings(r.warnings);
    if (!r.more) return;
    await this.alarmBy(Date.now() + 60_000);
  }

  /**
   * A solo turn (the record's compute, a page of the CI archive) ran last: the next alarm runs the
   * main turn whatever is due, so neither solo turn can keep the others waiting while refs keep
   * moving or a backlog lasts (program issues/do-alarm-isolation.md). In memory: an object that is
   * evicted between turns at worst runs one more solo turn first.
   */
  private mainOwed = false;

  override async alarm(): Promise<void> {
    if (!this.mainOwed) {
      // The record summary's compute gets a turn of its own (repo/record.ts): this invocation is
      // then engine 1 + D1 ≤ 1 and nothing else, and everything below runs on the next turn, at
      // once. So the record adds nothing to the other turns' subrequests, whatever else is due.
      const recordAt = this.passDue("record");
      if (recordAt !== undefined && recordAt <= Date.now()) {
        await retain(this.ctx.storage, "record", Date.now(), (t) =>
          this.recordPass(t),
        );
        this.mainOwed = true;
        await this.alarmBy(Date.now());
        return;
      }
      // So does a page of check runs' archive (ci/retention.ts: ≤ ARCHIVE_PAGE R2 puts), scheduled
      // by retention() below.
      const archiveAt = this.passDue("ci_archive");
      if (archiveAt !== undefined && archiveAt <= Date.now()) {
        await retain(this.ctx.storage, "ci_archive", Date.now(), async (t) => {
          const next = await archiveChecks(
            this.ctx.storage,
            this.env.packs,
            this.meta("key") ?? "",
            t,
          );
          return next === undefined ? undefined : Math.max(next, t + 1000);
        });
        this.mainOwed = true;
        await this.alarmBy(Date.now());
        return;
      }
    }
    this.mainOwed = false;
    // Each pass below stands alone (src/retention.ts alone and retain): one that throws (an engine
    // that's down fails the repack) is logged, the rest still run, and it is tried again backing
    // off from a minute to an hour while it keeps failing. A budget overrun is a design error, not
    // a fault: it propagates.
    const st = this.ctx.storage;
    // CI's step names the repository; a DO not yet created has no name and no CI.
    const named = repoIdentity(this.sql)?.full_name;
    if (named !== undefined)
      await alone(st, "ci", Date.now(), () => ciAlarm(st, this.env, named));
    await alone(st, "merge queue", Date.now(), () => this.queueAlarm());
    // Overlap's index step (overlap/store.ts): local SQL, its events leave with this flush.
    // Watches' step (watches/store.ts) rides the same pass: local SQL, events out with this flush.
    await retain(st, "overlap", Date.now(), (t) =>
      st.transactionSync(() => {
        const repo =
          repoIdentity(this.sql)?.full_name ?? this.meta("name") ?? "";
        const a = ov.step(this.sql, this.overlapEmit, repo, t);
        const b = wt.step(
          this.sql,
          this.overlapEmit,
          repo,
          this.headRef() ?? null,
          t,
        );
        return a === undefined ? b : b === undefined ? a : Math.min(a, b);
      }),
    );
    await alone(st, "flush", Date.now(), () => this.flush());
    // The record feed (repo/record-feed.ts): one page of what the record found for particular
    // logins (decisions asked of them), to the Inboxes of the logins they name: one sendBatch.
    await retain(st, "record_feed", Date.now(), (t) => this.recordFeedPass(t));
    // The tree mirror (treemirror.ts): one engine page when the default branch moved.
    await retain(st, "tree_mirror", Date.now(), (t) => this.mirrorPass(t));
    // R2 multipart uploads past their deadline (repo/uploads.ts): ≤ UPLOAD_SWEEP aborts, none
    // when nothing is due (local SQL only then).
    await retain(st, "uploads", Date.now(), (t) => this.uploadsPass(t));
    // Kept tips past the restore window (archiveExpiryPage, local SQL only). Before the packs step,
    // so a scan in this turn already walks without them, rather than a day later.
    await retain(st, "archive_expiry", Date.now(), (t) =>
      this.archiveExpiryPage(t),
    );
    // One call for packs a turn: a repack, else a reclaim step, else a page of the orphan sweep
    // (CEILINGS.Repo). One pass, so a failed repack doesn't spend a second call this turn.
    await alone(st, "packs", Date.now(), async () => {
      if (!(await this.repack()) && !(await this.reclaim()))
        await this.orphanPage();
    });
    await alone(st, "collect", Date.now(), () => this.collectPacks());
    await alone(st, "sweep", Date.now(), () => this.sweep());
    await alone(st, "storage", Date.now(), () => this.reportStorage());
    await alone(st, "ci charges", Date.now(), () => this.flushCiCharges());
    await alone(st, "exports", Date.now(), () =>
      exp.expireExportState(this.sql, Date.now()),
    );
    await alone(st, "retention", Date.now(), () => this.retention(Date.now()));
    // A record compute due later (or due now, armed meanwhile) keeps the alarm set for its turn.
    const recordNext = this.passDue("record");
    if (recordNext !== undefined) await this.alarmBy(recordNext);
  }

  /** When a pass of _retention (src/retention.ts) is next due, or undefined when it has no row. */
  private passDue(pass: string): number | undefined {
    return this.sql
      .exec<{ due: number }>("SELECT due FROM _retention WHERE pass = ?", pass)
      .toArray()[0]?.due;
  }

  /** One record compute; due again shortly if refs moved while it ran, else done (undefined). */
  private async recordPass(now: number): Promise<number | undefined> {
    const stale = record.recordStale(this.sql);
    if (!stale && !record.issuesBuilding(this.sql)) return undefined;
    const s = this.state();
    if (s.key === null) return undefined;
    const tx = <T>(fn: () => T) => this.ctx.storage.transactionSync(fn);
    const st = { key: s.key, packs: s.packs, head: s.head, refs: s.refs };
    // Refs moved: the summary and the index together. Else the issue index's next rebuild page alone.
    if (stale) {
      const moved = await record.computeRecord(this.env, this.sql, tx, st);
      if (moved) return now + record.RECORD_DELAY_MS;
      return record.issuesBuilding(this.sql)
        ? now + record.ISSUES_PAGE_DELAY_MS
        : undefined;
    }
    return (await record.issuesPage(this.env, this.sql, tx, st))
      ? now + record.ISSUES_PAGE_DELAY_MS
      : undefined;
  }

  /** GET /api/repos/:repo/record/board[?project=] (repo/record.ts readBoard): DO SQL only. */
  async recordBoard(
    project = "",
    /** Only cards due on or before this date (YYYY-MM-DD). */
    due?: string,
  ): Promise<
    | (record.Board & {
        columns_file: { path: string; ref: string; toDefault: boolean } | null;
      })
    | "no-project"
    | "no-board"
  > {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    const board = record.readBoard(this.sql, project, due);
    if (typeof board !== "object") return board;
    // The file a column added or renamed is written to, and on which branch (conversations/routes.ts
    // changeColumns): the gateway says from it whether the viewer may change the columns.
    const t = convRead.newIssueTarget(this.sql, project);
    const plan =
      t === null
        ? null
        : record.readColumnPlan(
            this.sql,
            project,
            null,
            t.ref === null ? null : t.ref.replace(/^refs\/heads\//, ""),
          );
    const s = this.stateFor(t?.ref === null || t === null ? [] : [t.ref]);
    const ref = t?.ref ?? s.head;
    return {
      ...board,
      columns_file:
        plan === null || ref === null
          ? null
          : {
              path: record.columnsFile(project, plan.folder, plan.schema),
              ref,
              toDefault: ref === s.head,
            },
    };
  }

  /** GET /api/repos/:repo/record/schema[?project=] (repo/record.ts readIssueSchema): DO SQL only. */
  async recordSchema(
    project = "",
  ): Promise<ReturnType<typeof record.readIssueSchema>> {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    return record.readIssueSchema(this.sql, project);
  }

  /** GET /api/repos/:repo/record/counts[?project=] (repo/record.ts readValueCounts): DO SQL only. */
  /** What .githost/config says of transcripts (runners/sessions-routes.ts, at a start): DO SQL only. */
  transcriptsConfig(): ReturnType<typeof record.transcriptsConfig> {
    return record.transcriptsConfig(this.sql);
  }

  /**
   * A session's guide (runners/guide.ts): the default branch's tip, the packs to read it from, the
   * storage key, and `.githost/config`'s `roles:` folder (`roles` without one). Null: no commits.
   * DO SQL only.
   */
  guideAt(): {
    commit: string;
    packs: string[];
    key: string | null;
    roles: string;
  } | null {
    const s = this.stateFor([null]);
    const tip = s.refs.find((r) => r.name === s.head);
    if (tip === undefined) return null;
    return {
      commit: tip.peeled ?? tip.oid,
      packs: s.packs,
      key: s.key,
      roles: record.rolesConfig(this.sql),
    };
  }

  async recordCounts(
    project = "",
  ): Promise<record.ValueCounts | "no-project" | "no-issues"> {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    return record.readValueCounts(this.sql, project);
  }

  /** GET /api/repos/:repo/record/conversation?path=&cursor= (repo/record.ts readConversation): DO SQL only. */
  async recordConversation(
    path: string,
    cursor: string,
  ): Promise<record.Conversation | null> {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    return record.readConversation(this.sql, path, cursor);
  }

  /** GET …/conversations/<subject> (conversations/read.ts readConversation): DO SQL only. */
  async conversation(
    id: conv.SubjectId,
    cursor: string,
  ): Promise<conv.Conversation | null> {
    record.recordFirst(this.sql);
    return convRead.readConversation(this.sql, id, cursor);
  }

  /**
   * The issue file a number names (record.ts numberedFile), read as a conversation (its first
   * page): GitHub's issue routes answer with it where no database issue has the number. DO SQL only.
   */
  async numberedIssue(
    n: number,
  ): Promise<
    (conv.Conversation & { commentIds: Record<string, number> }) | null
  > {
    record.recordFirst(this.sql);
    const path = record.numberedFile(this.sql, n);
    const v =
      path === null
        ? null
        : convRead.readConversation(this.sql, { kind: "file", path }, "");
    if (v === null) return null;
    // Its comments' ids (record.ts commentFileId): the REST comment routes name them by these.
    const commentIds: Record<string, number> = {};
    for (const e of v.entries.slice(1))
      commentIds[e.id] = record.commentFileId(this.sql, e.id);
    return { ...v, commentIds };
  }

  /**
   * An issue file's comments [offset, offset + limit), read through its conversation's pages
   * (50 a page), with their ids and the true total. Reads at most MAX_FILE_COMMENTS deep: the
   * route refuses a page past it. Null when the number names no issue file. DO SQL only.
   */
  numberedIssueComments(
    n: number,
    offset: number,
    limit: number,
  ): {
    entries: conv.Entry[];
    ids: Record<string, number>;
    total: number;
  } | null {
    record.recordFirst(this.sql);
    const path = record.numberedFile(this.sql, n);
    if (path === null) return null;
    const want = Math.min(offset + limit, record.MAX_FILE_COMMENTS);
    const comments: conv.Entry[] = [];
    let cursor: string | null = "";
    let total = 0;
    while (cursor !== null && comments.length < want) {
      const v = convRead.readConversation(
        this.sql,
        { kind: "file", path },
        cursor,
      );
      if (v === null)
        return cursor === "" ? null : { entries: [], ids: {}, total };
      if (cursor === "") total = v.count;
      comments.push(...(cursor === "" ? v.entries.slice(1) : v.entries));
      cursor = v.next;
    }
    const entries = comments.slice(offset, want);
    const ids: Record<string, number> = {};
    for (const e of entries) ids[e.id] = record.commentFileId(this.sql, e.id);
    return { entries, ids, total };
  }

  /** The id of the comment file at `path` (record.ts commentFileId): given now if it has none. DO SQL only. */
  async commentFileId(path: string): Promise<number> {
    return record.commentFileId(this.sql, path);
  }

  /**
   * The comment file an id from commentFileId names, while the index holds it: its entry, and its
   * issue's path and number. Null for an id never given, or whose file has gone. DO SQL only.
   */
  async fileComment(id: number) {
    record.recordFirst(this.sql);
    return convRead.fileComment(this.sql, id);
  }

  /**
   * What CLOSE_FILES closes (conversations/close.ts): the open issue files among `numbers` that the
   * first one found's branch holds, each with its schema's state key and closing value, that
   * branch's tip and packs; `rest`, the numbers held on other branches. DO SQL only.
   */
  closeTargets(numbers: number[]): {
    key: string;
    ref: string;
    tip: string;
    packs: string[];
    files: { path: string; title: string; column: string; closed: string }[];
    rest: number[];
  } | null {
    record.recordFirst(this.sql);
    const rows = this.sql
      .exec<{
        number: number;
        path: string;
        project: string;
        branch: string | null;
        title: string;
        front: string;
      }>(
        `SELECT fn.number, i.path, i.project, i.branch, i.title, i.front
         FROM file_numbers fn JOIN record_issues i ON i.path = fn.path AND i.kind = 'issue'
         WHERE fn.number IN (SELECT value FROM json_each(?)) ORDER BY fn.number`,
        JSON.stringify(numbers),
      )
      .toArray()
      .flatMap((r) => {
        const keys = record.issueKeys(this.sql, r.project);
        if (keys.closed === null) return [];
        const v: unknown = (JSON.parse(r.front) as Record<string, unknown>)[
          keys.column
        ];
        const now = Array.isArray(v) ? (v[0] as unknown) : v;
        return now === keys.closed
          ? []
          : [{ ...r, column: keys.column, closed: keys.closed }];
      });
    const branch = rows[0]?.branch;
    if (branch === undefined) return null;
    const s = this.stateFor([branch === null ? null : `refs/heads/${branch}`]);
    const ref = branch === null ? s.head : `refs/heads/${branch}`;
    const tip = s.refs.find((r) => r.name === ref)?.oid;
    if (s.key === null || ref === null || tip === undefined) return null;
    return {
      key: s.key,
      ref,
      tip,
      packs: s.packs,
      files: rows
        .filter((r) => r.branch === branch)
        .map(({ path, title, column, closed }) => ({
          path,
          title,
          column,
          closed,
        })),
      rest: rows.filter((r) => r.branch !== branch).map((r) => r.number),
    };
  }

  /** GET …/conversations (conversations/read.ts listSubjects): one query, DO SQL only. */
  async subjects(filter: conv.SubjectFilter): Promise<conv.SubjectPage> {
    record.recordFirst(this.sql);
    return convRead.listSubjects(this.sql, filter);
  }

  /**
   * Where a write to a file subject goes (conversations/write.ts): the issue file (`path`) or a new
   * issue's folder (`project`), its branch resolved, that branch's tip, and the packs to read it
   * from. Null when the index doesn't hold the issue, or the repository has no `issues:` there.
   */
  conversationTarget(
    to: { path: string } | { project: string },
    /** New issues' titles: the open issues like each (conversations/read.ts similarIssues). */
    titles: string[] = [],
    /** New issues' parents: which of them the index holds (conversations/read.ts knownIssues). */
    parents: string[] = [],
  ):
    | (Omit<convRead.FileTarget, "ref"> & {
        ref: string;
        /** Is `ref` the default branch (the hooks file is guarded there: auth/can.ts pathsWritable)? */
        toDefault: boolean;
        tip: string | null;
        packs: string[];
        similar: convRead.Similar[][];
        parents: string[];
      })
    | null {
    const t =
      "path" in to
        ? convRead.issueTarget(this.sql, to.path)
        : convRead.newIssueTarget(this.sql, to.project);
    if (t === null) return null;
    const s = this.stateFor([t.ref]);
    const ref = t.ref ?? s.head;
    if (ref === null) return null;
    return {
      ...t,
      ref,
      toDefault: ref === s.head,
      tip: s.refs.find((r) => r.name === ref)?.oid ?? null,
      packs: s.packs,
      similar: convRead.similarIssues(this.sql, titles),
      parents: convRead.knownIssues(this.sql, parents),
    };
  }

  /**
   * A board's columns changed (conversations/routes.ts): where the project's issues are written
   * (its branch, the tip and packs) and what the change touches (record.ts readColumnPlan): its
   * schema, and with `value`, the issue files in that state. DO SQL only.
   */
  columnTarget(
    project: string,
    value: string | null,
  ): {
    ref: string;
    toDefault: boolean;
    tip: string | null;
    packs: string[];
    plan: {
      schema: {
        source: string;
        text: string;
        write_to: string;
        state: { key: string; values: string[] };
      };
      folder: string;
      issues: string[];
      more: boolean;
      elsewhere: { count: number; branches: string[] };
    };
  } | null {
    const t = convRead.newIssueTarget(this.sql, project);
    if (t === null) return null;
    const s = this.stateFor([t.ref]);
    const ref = t.ref ?? s.head;
    if (ref === null) return null;
    const plan = record.readColumnPlan(
      this.sql,
      project,
      value,
      t.ref === null ? null : t.ref.replace(/^refs\/heads\//, ""),
    );
    if (plan === null) return null;
    const { source, text, write_to, state } = plan.schema;
    return {
      ref,
      toDefault: ref === s.head,
      tip: s.refs.find((r) => r.name === ref)?.oid ?? null,
      packs: s.packs,
      plan: {
        ...plan,
        schema: {
          source,
          text,
          write_to,
          state: { key: state.key, values: state.values },
        },
      },
    };
  }

  /** GET …/conversations?similar=<title> (conversations/read.ts similarIssues): DO SQL only. */
  similarTo(title: string): convRead.Similar[] {
    return convRead.similarIssues(this.sql, [title])[0] ?? [];
  }

  /**
   * A conversation's commit (conversations/routes.ts): commitFiles, then the files it wrote noted
   * in the issue index in this same call (record.ts noteCommitted), so the writer's next read sees
   * them: read-your-writes at no extra subrequest. The record pass overwrites the rows later.
   */
  async conversationCommit(
    a: Actor,
    req: CommitRequest,
  ): Promise<CommitResult> {
    const r = await this.commitFiles(a, req);
    if (!("ok" in r)) return r;
    if (req.reach !== undefined)
      for (const e of req.edits)
        if (e.base === null && e.content !== null)
          record.commentFileId(this.sql, e.path, req.reach);
    const dec = new TextDecoder();
    record.noteCommitted(this.sql, {
      sha: r.ok.commit,
      at: Date.now(),
      author: {
        login: a.name,
        name: a.name,
        email: gitIdentity({ login: a.name, id: a.id }, noreplyHost(this.env))
          .email,
        kind: a.kind === "agent" ? "agent" : "user",
        owner: a.kind === "agent" ? (a.owner ?? null) : null,
      },
      branch:
        req.ref === this.headRef()
          ? null
          : req.ref.replace(/^refs\/heads\//, ""),
      files: req.edits.map((e) => ({
        path: e.path,
        text: e.content === null ? null : dec.decode(e.content),
      })),
    });
    return r;
  }

  /** GET /api/repos/:repo/decisions/<path> (repo/record.ts readDecision): one decision from the index. DO SQL only. */
  async recordDecision(
    viewer: record.Viewer & { write: boolean },
    path: string,
  ): Promise<record.DecisionPage | null> {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    return record.readDecision(this.sql, viewer, path);
  }

  /**
   * GET /api/repos/:repo/record[?project=] (repo/record.ts): a page of the stored record, its
   * for_you lines for this viewer. DO SQL only; a record older than the refs is left as it is while
   * its compute is due.
   */
  async recordSummary(
    viewer: record.Viewer,
    project = "",
  ): Promise<record.RecordSummary | "no-project"> {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
    return record.readRecord(this.sql, viewer, project);
  }

  /** Arms the pass when the summary is older than the refs (a read's part, as recordSummary's). */
  private async armRecord(): Promise<void> {
    record.recordFirst(this.sql);
    if (record.recordStale(this.sql))
      await retainBy(
        this.ctx.storage,
        "record",
        Date.now() + record.RECORD_DELAY_MS,
      );
  }

  /**
   * GET /api/repos/:repo/projects?path= (repo/record.ts readProject), and the Overview's page
   * read: one project's page for this viewer, the root's ("") in every repository. DO SQL only.
   */
  async projectRead(
    viewer: record.Viewer,
    path: string,
  ): Promise<record.ProjectPage | "no-project"> {
    await this.armRecord();
    return record.readProject(this.sql, viewer, path);
  }

  /** GET /api/repos/:repo/projects[?under=&after=] (repo/record.ts readProjects): DO SQL only. */
  async projectList(
    under: string,
    after: string | undefined,
  ): Promise<record.ProjectList | "no-project"> {
    await this.armRecord();
    return record.readProjects(this.sql, under, after);
  }

  /**
   * Where POST /api/repos/:repo/projects writes (projects/routes.ts): the default branch, its tip
   * and packs, and the status file name a project holds. Null: no commits yet. DO SQL only.
   */
  projectTarget(): {
    ref: string;
    tip: string;
    status: string | null;
  } | null {
    const s = this.stateFor([null]);
    const tip = s.refs.find((r) => r.name === s.head);
    if (s.head === null || tip === undefined) return null;
    return { ref: s.head, tip: tip.oid, status: record.statusName(this.sql) };
  }

  /** What this repository keeps only for a while (src/retention.ts, docs/selfhost/retention.md): one bounded page of each, when due. */
  private async retention(now: number): Promise<void> {
    // Past 2 GB, a daily warning naming the largest tables (src/storagewatch.ts).
    await warnIfLarge(
      this.ctx.storage,
      `Repo DO ${repoIdentity(this.sql)?.full_name ?? this.meta("key") ?? this.ctx.id.toString()}`,
      now,
    );
    await this.outbox.prune(now);
    await retain(this.ctx.storage, "ci_events", now, (t) =>
      pruneCiEvents(this.sql, t),
    );
    await retain(this.ctx.storage, "hook_deliveries", now, (t) =>
      hooks.pruneDeliveries(this.sql, t),
    );
    await retain(this.ctx.storage, "ci_logs", now, (t) =>
      expireCiLogs(this.ctx.storage, this.env.packs, this.meta("key") ?? "", t),
    );
    await retain(this.ctx.storage, "ci_artifacts", now, (t) =>
      pruneArtifactRows(this.sql, t),
    );
    await retain(this.ctx.storage, "ci_caches", now, (t) =>
      pruneCacheRows(this.sql, t),
    );
    // Branches with no push for 30 days are stale, not active work (overlap/store.ts).
    await retain(this.ctx.storage, "overlap_stale", now, (t) =>
      this.ctx.storage.transactionSync(() => ov.sweepStale(this.sql, t)),
    );
    // Only when check runs are next due to be archived: the archive is a turn of its own (alarm).
    await retain(this.ctx.storage, "ci_archive", now, (t) =>
      archiveDue(this.sql, t),
    );
    // Not retention, but the same bounded pages: the search index's backfill after the upgrade.
    await retain(this.ctx.storage, "search_fts", now, (t) =>
      this.ctx.storage.transactionSync(() => rs.ftsBackfill(this.sql))
        ? undefined
        : t,
    );
    // And involvement's: open items' snapshots to their people's Inbox DOs, a page per pass.
    await retain(this.ctx.storage, "search_involve", now, (t) =>
      this.involveBackfill(t),
    );
  }

  /** One page of the record feed (repo/record-feed.ts): sent, then forgotten. Null when none are left. */
  private async recordFeedPass(now: number): Promise<number | undefined> {
    const id = repoIdentity(this.sql)?.id;
    const q = this.env.NotifyDeliverQueue;
    // A repository without an id has no key in any Inbox.
    if (id === undefined) {
      feedDrop(this.sql);
      return undefined;
    }
    const page = feedPage(this.sql, id);
    if (page.messages.length > 0)
      await q.sendBatch(
        page.messages.map((body) => ({ body, contentType: "json" as const })),
      );
    feedSent(this.sql, page.sent);
    return page.more ? now : undefined;
  }

  /** One involvement backfill page (search/involve.ts): sent, then the cursor moves. Null when done. */
  private async involveBackfill(now: number): Promise<number | undefined> {
    const page = involveBackfill(this.sql);
    const repo = repoIdentity(this.sql);
    if (page === null || repo === undefined) return undefined;
    if (page.items.length > 0) {
      const notify = this.env.NOTIFY_QUEUE;
      const handle = this.meta("name") ?? handleOf(repo.full_name);
      await notify.sendBatch(
        involveMessages(repo, handle, page.items, now).map((body) => ({
          body,
          contentType: "json" as const,
        })),
      );
      involveSent(this.sql, page.items);
    }
    this.setMeta("involve_backfill_through", String(page.through));
    return page.through >= Number.MAX_SAFE_INTEGER ? undefined : now;
  }

  // ---- export and restore (repo/export.ts, docs/selfhost/backup.md) ----

  /** Snapshot the repository for an export (one transaction) and describe it. */
  async exportStart(): Promise<exp.ExportManifest> {
    exp.expireExportState(this.sql, Date.now());
    const s = this.state();
    const m = exp.exportStart(
      this.ctx.storage,
      exp.exportedRepo(this.sql, s.key ?? this.meta("key") ?? "", s.head),
    );
    // The alarm drops the snapshot (and its pins) when its day is up, if nothing wakes it sooner.
    await this.alarmBy(Date.now() + exp.KEEP_MS + 1);
    return m;
  }
  /** Arm the DO's one alarm for `t`, unless it's already armed sooner. */
  private async alarmBy(t: number): Promise<void> {
    await alarmBy(this.ctx.storage, t);
  }
  exportManifest(id: string): exp.ExportManifest | undefined {
    return exp.exportManifest(this.sql, id);
  }
  /** One page of a snapshot table; null when the export or table is unknown. */
  exportRows(
    id: string,
    table: string,
    after: number,
  ): ReturnType<typeof exp.exportRows> | { gone: string } {
    try {
      return exp.exportRows(this.sql, id, table, after);
    } catch (e) {
      if (e instanceof exp.ExportGone) return { gone: e.message };
      throw e;
    }
  }
  async exportDrop(id: string): Promise<boolean> {
    if (exp.exportManifest(this.sql, id) === undefined) return false;
    exp.exportDrop(this.sql);
    // Packs it pinned may be due now.
    if (
      this.sql.exec("SELECT 1 FROM pack_garbage LIMIT 1").toArray().length > 0
    )
      await this.collectPacks();
    return true;
  }
  private restoring<T>(fn: () => T): Result<T> {
    try {
      return { ok: fn() };
    } catch (e) {
      if (e instanceof exp.RestoreError)
        return { error: e.message, status: 422 };
      throw e;
    }
  }
  async restoreStart(m: JsonObject): Promise<Result<string>> {
    exp.expireExportState(this.sql, Date.now());
    const r = this.restoring(() =>
      exp.restoreStart(this.ctx.storage, m, REPO_MIGRATIONS),
    );
    await this.alarmBy(Date.now() + exp.KEEP_MS + 1); // drops a restore abandoned half way
    return r;
  }
  restoreManifest(id: string): Result<exp.RestoreManifest> {
    return this.restoring(() => exp.restoreManifest(this.sql, id));
  }
  restoreRows(
    id: string,
    table: string,
    columns: string[],
    rows: unknown[][],
  ): Result<number> {
    return this.restoring(() =>
      exp.restoreRows(this.sql, id, table, columns, rows),
    );
  }
  /** Replace the tables with the staged export; then the index hears the repository afresh. */
  async restoreCommit(id: string): Promise<Result<number>> {
    const key = this.meta("key") ?? "";
    const out = this.restoring(() =>
      exp.restoreCommit(this.ctx.storage, id, REPO_MIGRATIONS, key),
    );
    if ("ok" in out) {
      touchState(this.sql);
      // No queue step survives a restore: every merge queue group is built again (docs/selfhost/backup.md).
      this.ctx.storage.transactionSync(() =>
        queue.restored(this.db, Date.now()),
      );
      // Nor does any CI run in flight: each ends cancelled, saying so (CiStore.restored). The CI
      // store takes this repository's name, which a restore under a new name changes.
      this.ctx.storage.transactionSync(() => {
        new CiStore(
          this.ctx.storage,
          this.env,
          this.meta("full_name") ?? "",
        ).restored(Date.now());
        bumpCiVersion(this.sql);
      });
      await this.flush();
      // The restored rows keep their own times: what's already past a window goes now.
      await this.retention(Date.now());
      await this.armQueueAlarm();
    }
    return out;
  }

  private nextSweep(): number | null {
    const at = this.sql
      .exec<{ at: number | null }>(
        "SELECT min(at) AS at FROM (SELECT at FROM sweeps UNION ALL SELECT at FROM pack_releases)",
      )
      .one().at;
    const code = rs.nextGarbage(this.sql);
    return at === null ? code : code === null ? at : Math.min(at, code);
  }

  /**
   * One page of a deleted repository's R2 objects: list ≤1000 under the first due prefix and
   * delete them in one call (2 subrequests; 3 with a ledger release first), then come back while
   * any remain. Then ≤ 1000 code search segments past their grace period, in one delete (1).
   */
  private async sweep(): Promise<void> {
    const now = Date.now();
    // A deleted networked repository's packs: ≤1000 of one holder to its ledger (1 call).
    const rel = this.sql
      .exec<{ holder: string; network: string }>(
        "SELECT holder, network FROM pack_releases WHERE at <= ? ORDER BY at LIMIT 1",
        now,
      )
      .toArray()[0];
    if (rel !== undefined) {
      const keys = this.sql
        .exec<{ key: string }>(
          "SELECT key FROM pack_releases WHERE holder = ? AND network = ? AND at <= ? LIMIT 1000",
          rel.holder,
          rel.network,
          now,
        )
        .toArray()
        .map((r) => r.key);
      await this.env.REPO.get(
        this.env.REPO.idFromName(ledgerName(rel.network)),
      ).releasePacks(rel.holder, keys);
      for (const k of keys)
        this.sql.exec(
          "DELETE FROM pack_releases WHERE key = ? AND holder = ?",
          k,
          rel.holder,
        );
    }
    // Everything else under a deleted id: one page of one prefix (list + delete, 2 calls).
    const due = this.sql
      .exec<{ prefix: string }>(
        "SELECT prefix FROM sweeps WHERE at <= ? ORDER BY at, prefix LIMIT 1",
        now,
      )
      .toArray()[0];
    if (due !== undefined) {
      const page = await this.env.packs.list({
        prefix: due.prefix,
        limit: 1000,
      });
      if (page.objects.length > 0)
        await this.env.packs.delete(page.objects.map((o) => o.key));
      if (!page.truncated)
        this.sql.exec("DELETE FROM sweeps WHERE prefix = ?", due.prefix);
    }
    // Code search segments past their grace period (search/repo.ts): one batched delete.
    const garbage = rs.dueGarbage(this.sql, now);
    if (garbage.length > 0) {
      await this.env.packs.delete(garbage);
      rs.forgetGarbage(this.sql, garbage);
    }
    const next = this.nextSweep();
    if (next === null) return;
    await this.alarmBy(Math.max(next, now));
  }

  // ---- packs: geometric repack (charter: bounded subrequests; PLAN.md "Bounded subrequests") ----

  private async scheduleRepack(): Promise<void> {
    if (repackPlan(this.packList(), undefined, repackMax(this.env)) === null)
      return;
    await this.alarmBy(Date.now());
  }

  /**
   * One geometric step: the engine merges the planned packs into one (objects held by kept packs
   * left out; never more than the merge cap, repackPlan), stores it in R2, and the pack list
   * swaps in one transaction. The merged packs'
   * R2 objects are deleted later (collectPacks), so a clone already streaming them finishes.
   * A failure throws, and the alarm retries.
   */
  private async repack(): Promise<boolean> {
    // Not while a rewrite is under way: a merge of a pack older than its pick would leave out what
    // the pick still holds, which the rewrite leaves to that older pack (reclaimStale). The
    // rewrite's swap or drop ends it within minutes, and the alarm repacks then.
    if (this.reclaimJob() !== undefined) return false;
    const packs = this.packList();
    const plan = repackPlan(packs, undefined, repackMax(this.env));
    const repo = this.meta("key");
    if (plan === null || repo === undefined) return false;
    const merge = plan.map((i) => {
      const p = packs[i];
      if (p === undefined)
        throw new Error(`repack plan names pack ${i} of ${packs.length}`);
      return p.key;
    });
    const key = `${repo}/${Date.now()}-${crypto.randomUUID()}.pack`;
    const res = await engineFetch(
      this.env,
      `${this.env.ENGINE_URL}/repos/${repo}/repack`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The repository's objects and bytes, which size its engine (engine-size.ts).
          [OBJECTS]: String(packs.reduce((a, p) => a + p.objects, 0)),
          [BYTES]: String(packs.reduce((a, p) => a + p.bytes, 0)),
        },
        body: JSON.stringify({ packs: packs.map((p) => p.key), merge, key }),
      },
    );
    if (!res.ok)
      throw new Error(`repack: engine ${res.status}: ${await res.text()}`);
    const out = await res.json<{ objects: number; bytes: number }>();
    const now = Date.now();
    const swapped = this.ctx.storage.transactionSync(() => {
      const live = new Set(this.packList().map((p) => p.key));
      if (!merge.every((k) => live.has(k))) return false;
      const cut = mergedCut(this.packCuts(), new Set(merge));
      for (const k of merge) {
        this.sql.exec("DELETE FROM packs WHERE key = ?", k);
        this.sql.exec(
          "INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)",
          k,
          now,
        );
      }
      // Objects kept packs hold were left out, so it overlaps none of them. `merge` names what it
      // holds, so a push the engine checked against the packs it replaced isn't counted as
      // overlapping it (insertPack's `known`).
      if (out.objects > 0)
        this.insertPack(
          key,
          out.objects,
          out.bytes,
          0,
          "githost",
          undefined,
          cut,
          merge,
        );
      return true;
    });
    if (!swapped || out.objects === 0)
      this.sql.exec(
        "INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)",
        key,
        now,
      );
    await this.scheduleRepack();
    // Sooner than whatever else is armed (the DO's one alarm is shared: CI's watchdog, sweeps).
    await this.alarmBy(now + PACK_GRACE_MS);
    return true;
  }

  /**
   * One page of the kept tips' expiry (ARCHITECTURE.md "Kept tips"): archive refs whose time is
   * past the restore window are deleted, each logged as githost's update, and the reclaim scan is
   * then due, so the rewrite takes what only they kept. The namespace is read in name order from a
   * cursor (meta archive_expiry_cursor), ARCHIVE_EXPIRY_PAGE rows a turn; a full page continues at
   * once, and a finished scan comes back in a day, so a tip goes at most a day past its window.
   * Nothing archived: no pass until an archive write arms it.
   */
  /**
   * An administrator's expiry of this repository's kept tips (POST /api/admin/repos/:r/kept/expire):
   * every kept tip archived at or before `before` (all of them: now) goes on the expiry pass, which
   * starts at once and pages as it always does (ARCHIVE_EXPIRY_PAGE a turn), logs each as
   * githost's, and makes the frozen-pack rewrite due, so packs only they reached are released.
   * → how many kept tips there are now (the pass takes those archived by `before`).
   */
  async expireKept(before: number): Promise<{ kept: number }> {
    this.setMeta("archive_expire_before", String(before));
    this.setMeta("archive_expiry_cursor", "");
    await retainBy(this.ctx.storage, "archive_expiry", Date.now());
    return {
      kept: this.sql
        .exec<{
          n: number;
        }>(
          "SELECT count(*) AS n FROM refs WHERE name > ? AND name < ?",
          ARCHIVE_PREFIX,
          ARCHIVE_END,
        )
        .one().n,
    };
  }

  /**
   * Record an R2 multipart upload under this repository's storage that just started
   * (repo/uploads.ts): the alarm aborts it at `until` unless uploadEnded comes first.
   */
  async ownUpload(key: string, uploadId: string, until: number): Promise<void> {
    uploads.ownUpload(this.sql, key, uploadId, until);
    await retainBy(this.ctx.storage, "uploads", Math.max(until, Date.now()));
  }

  /**
   * ownUpload, unless this repository already owns `most` uploads under `prefix`: false then, and
   * nothing recorded. The count and the record are one step, so two starts can't both pass.
   */
  async ownUploadAtMost(
    key: string,
    uploadId: string,
    until: number,
    prefix: string,
    most: number,
  ): Promise<boolean> {
    if (uploads.ownedUnder(this.sql, prefix) >= most) return false;
    await this.ownUpload(key, uploadId, until);
    return true;
  }

  /** An upload completed or was aborted: nothing left to abort. */
  uploadEnded(uploadId: string): void {
    uploads.forgetUpload(this.sql, uploadId);
  }

  /** How many uploads this repository owns now (tests). */
  ownedUploads(): number {
    return uploads.ownedUploads(this.sql);
  }

  /**
   * One turn of the uploads' owner: abort at most UPLOAD_SWEEP uploads past their deadline, one R2
   * call each (an upload already gone is forgotten too). → when to come back: at once while more
   * are due, else at the next deadline, else never.
   */
  private async uploadsPass(now: number): Promise<number | undefined> {
    const due = uploads.dueUploads(this.sql, now, uploads.UPLOAD_SWEEP);
    for (const u of due) {
      try {
        await this.env.packs.resumeMultipartUpload(u.key, u.upload_id).abort();
      } catch (e) {
        // Completed or aborted meanwhile, or unknown to R2: nothing left to abort.
        console.log(`uploads: ${u.key} (${u.upload_id}): ${String(e)}`);
      }
      uploads.forgetUpload(this.sql, u.upload_id);
    }
    if (due.length > 0)
      console.log(`uploads: ${due.length} abandoned multipart uploads aborted`);
    if (due.length === uploads.UPLOAD_SWEEP) return now;
    return uploads.nextUploadDue(this.sql);
  }

  private archiveExpiryPage(now: number): number | undefined {
    const cursor = this.meta("archive_expiry_cursor");
    const from =
      cursor === undefined || cursor === "" ? ARCHIVE_PREFIX : cursor;
    const rows = this.sql
      .exec<{ name: string; oid: string }>(
        "SELECT name, oid FROM refs WHERE name > ? AND name < ? ORDER BY name LIMIT ?",
        from,
        ARCHIVE_END,
        ARCHIVE_EXPIRY_PAGE,
      )
      .toArray();
    // An administrator's expiry (expireKept) moves the cutoff earlier until its scan finishes.
    const asked = Number(this.meta("archive_expire_before") ?? "");
    const cutoff = Math.max(
      now - RESTORE_WINDOW_MS,
      Number.isFinite(asked) && asked > 0 ? asked : 0,
    );
    const expired = rows.filter((r) => {
      const m = ARCHIVED_AT.exec(r.name);
      if (m === null) return false;
      const [, y, mo, d, h, mi, se] = m;
      const at = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${se}Z`);
      return at <= cutoff;
    });
    this.ctx.storage.transactionSync(() => {
      for (const r of expired) {
        this.sql.exec("DELETE FROM refs WHERE name = ?", r.name);
        this.sql.exec(
          "INSERT INTO ref_log (agent, ref, old, new, at, kind, reason) VALUES ('githost', ?, ?, ?, ?, 'admin', 'expired')",
          r.name,
          r.oid,
          ZERO_ID,
          now,
        );
      }
      if (expired.length > 0) this.setMeta("reclaim_due", "1");
      // Asked for now: the scan that follows isn't held to RECLAIM_EVERY_MS since the last one.
      // A mark of its own, not reclaim_at cleared, which a scan in flight when the administrator
      // asked would set again on finishing, holding the purge a day (the kept-tips test's stall).
      if (expired.length > 0 && asked > 0) this.setMeta("reclaim_now", "1");
      const last = rows.at(-1)?.name;
      const more = rows.length === ARCHIVE_EXPIRY_PAGE && last !== undefined;
      this.setMeta("archive_expiry_cursor", more ? last : "");
      if (!more) this.setMeta("archive_expire_before", "");
    });
    if (expired.length > 0)
      console.log(
        `archive expiry: ${expired.length} kept tips past the restore window`,
      );
    if (rows.length === ARCHIVE_EXPIRY_PAGE) return now;
    const any =
      this.sql
        .exec(
          "SELECT 1 FROM refs WHERE name > ? AND name < ? LIMIT 1",
          ARCHIVE_PREFIX,
          ARCHIVE_END,
        )
        .toArray().length > 0;
    return any ? now + 86_400_000 : undefined;
  }

  // ---- packs: the frozen-pack rewrite (ARCHITECTURE.md "Frozen-pack rewrite"; engine reclaim.rs) ----

  /**
   * What everything live is reachable from (ARCHITECTURE.md "Frozen-pack rewrite"): every ref and
   * its peeled target; pull requests' heads, bases and merged commits; the merge queue's heads,
   * bases and group heads; open decisions' heads; draft releases' targets that are commit ids;
   * the push-hook registration's tree and bundle. Sorted, without repeats.
   */
  private reclaimRoots(): string[] {
    // One query each: Durable Objects' SQLite caps the terms of a compound SELECT. Only object
    // ids count (a queue entry's base or a release's target may name a branch).
    const oids = (q: string) =>
      this.sql
        .exec<{ oid: string | null }>(q)
        .toArray()
        .flatMap((r) => (r.oid !== null && OID.test(r.oid) ? [r.oid] : []));
    const all = new Set([
      ...oids("SELECT oid FROM refs"),
      ...oids("SELECT peeled AS oid FROM refs WHERE peeled IS NOT NULL"),
      ...oids("SELECT head AS oid FROM reviews"),
      ...oids("SELECT base AS oid FROM reviews WHERE base IS NOT NULL"),
      ...oids(
        "SELECT merged_oid AS oid FROM reviews WHERE merged_oid IS NOT NULL",
      ),
      ...oids(
        "SELECT group_head AS oid FROM queue_entries WHERE group_head IS NOT NULL",
      ),
      ...oids("SELECT head AS oid FROM queue_entries"),
      ...oids("SELECT base AS oid FROM queue_entries"),
      ...oids(
        "SELECT head AS oid FROM decisions WHERE state = 'open' AND head IS NOT NULL",
      ),
      ...oids("SELECT target AS oid FROM releases WHERE draft = 1"),
      ...oids("SELECT tree AS oid FROM push_hook_registration"),
      ...oids(
        "SELECT bundle AS oid FROM push_hook_registration WHERE bundle IS NOT NULL",
      ),
    ]);
    return [...all].sort();
  }

  /** The packs most recently replaced by a rewrite (at most 32), which pushes may not rely on. */
  private reclaimed(): string[] {
    return JSON.parse(this.meta("reclaim_gone") ?? "[]") as string[];
  }

  /** The scan's rows for the packs still live, in pack order. */
  private packLive(): PackLive[] {
    return this.sql
      .exec<PackLive>(
        "SELECT l.key, l.bytes, l.live, l.unreachable, l.duplicates FROM pack_live l JOIN packs p ON p.key = l.key ORDER BY p.seq",
      )
      .toArray();
  }

  /**
   * Packs a rewrite replaced whose forget step failed right after the swap (meta reclaim_forget):
   * due at once, so the next turn tries again (or after RECLAIM_RETRY_MS once one failed there).
   */
  private reclaimForget(): { keys: string[]; due: number } | undefined {
    const keys = JSON.parse(this.meta("reclaim_forget") ?? "[]") as string[];
    if (keys.length === 0) return undefined;
    return { keys, due: 0 };
  }

  /**
   * The forget step: the engine deletes its copies of `keys` and never fetches them again
   * (reclaim.rs `forget`), and they leave reclaim_forget. Throws on the engine's failure.
   */
  private async forgetReplaced(
    keys: string[],
    call: (action: string, body: unknown) => Promise<Response>,
  ): Promise<void> {
    const res = await call("forget", {
      keys,
      packs: this.packList().map((p) => p.key),
    });
    if (!res.ok)
      throw new Error(`forget: engine ${res.status}: ${await res.text()}`);
    const done = new Set(keys);
    this.setMeta(
      "reclaim_forget",
      JSON.stringify(
        (JSON.parse(this.meta("reclaim_forget") ?? "[]") as string[]).filter(
          (k) => !done.has(k),
        ),
      ),
    );
  }

  /** When the next reclaim step is due, or null when none is. */
  private reclaimNext(): number | null {
    const retry = Number(this.meta("reclaim_retry") ?? 0);
    const forget = this.reclaimForget();
    const other = this.reclaimOther(retry);
    if (forget === undefined) return other;
    const due = Math.max(retry, forget.due);
    return other === null ? due : Math.min(other, due);
  }

  /** When a rewrite or a scan is next due (reclaimNext without the forget step). */
  private reclaimOther(retry: number): number | null {
    if (this.reclaimJob() !== undefined) return retry;
    if (reclaimPick(this.packLive(), repackMax(this.env)) !== undefined)
      return retry;
    // A frozen pack that may overlap earlier ones, not scanned since it came: the scan's exact
    // count settles it now (a merge never will), not on the daily cadence.
    const unsettled =
      this.sql
        .exec(
          "SELECT 1 FROM packs p WHERE p.bytes > ? AND p.duplicates > 0 AND NOT EXISTS (SELECT 1 FROM pack_live l WHERE l.key = p.key) LIMIT 1",
          repackMax(this.env) / 2,
        )
        .toArray().length > 0;
    if (unsettled) return retry;
    if (this.meta("reclaim_due") !== "1") return null;
    if (this.meta("reclaim_now") === "1") return retry;
    return Math.max(
      retry,
      Number(this.meta("reclaim_at") ?? 0) + RECLAIM_EVERY_MS,
    );
  }

  private async scheduleReclaim(): Promise<void> {
    const next = this.reclaimNext();
    if (next !== null) await this.alarmBy(Math.max(next, Date.now()));
  }

  /** The rewrite under way (reclaim_job): its pack, its output's key, and the extras it reported. */
  private reclaimJob(): ReclaimJob | undefined {
    const j = this.meta("reclaim_job");
    return j === undefined || j === ""
      ? undefined
      : (JSON.parse(j) as ReclaimJob);
  }

  /**
   * Start or collect the rewrite of `job.pick` (engine reclaim.rs): one call, then the forget
   * step's one or two. The engine runs the job on its own and answers 202 until it ends, so no
   * call is held open through a rewrite's minutes and a lost connection loses nothing: the job
   * stays in reclaim_job and the next turn collects it by key (RECLAIM_POLL_MS on). Its answer
   * covers the roots this call sent, roots that moved since the job began included (the engine
   * walks them only beyond what it reached, and copies what they reach that only the old pack
   * holds into `extras`). The output replaces its pack in place (same position in the list), its
   * extras are listed after the rest, and the forget step follows at once, before any request
   * reads the new list. A root that moved during this call is collected again on the next turn,
   * at once, never by rewriting again. The old pack goes to pack_garbage and leaves R2 with the
   * merged packs (collectPacks). Only a job whose pack left the list meanwhile is dropped.
   */
  private async rewriteStep(
    job: ReclaimJob,
    roots: string[],
    keys: string[],
    call: (action: string, body: unknown) => Promise<Response>,
    repo: string,
    now: number,
  ): Promise<void> {
    const stale = reclaimStale(job, keys);
    if (stale !== undefined) return this.dropJob(job, now, repo, stale);
    this.setMeta("reclaim_job", JSON.stringify(job));
    const res = await call("rewrite", {
      packs: keys,
      pack: job.pick,
      roots,
      key: job.key,
      extra: `${repo}/${now}-${crypto.randomUUID()}.pack`,
    });
    if (res.status === 202) {
      this.setMeta("reclaim_retry", String(now + RECLAIM_POLL_MS));
      return;
    }
    if (!res.ok)
      throw new Error(`rewrite: engine ${res.status}: ${await res.text()}`);
    const out = await res.json<RewriteOut>();
    const pick = job.pick;
    const extras = out.extras.map((x) => x.key);
    // The extras this answer stored are the job's from now on: a drop below makes them garbage too.
    const collected: ReclaimJob = {
      ...job,
      extras: [...new Set([...job.extras, ...extras])],
    };
    this.setMeta("reclaim_job", JSON.stringify(collected));
    const sent = new Set(roots);
    const swapped = this.ctx.storage.transactionSync(() => {
      if (
        reclaimStale(
          job,
          this.packList().map((p) => p.key),
        ) !== undefined
      )
        return "gone";
      if (!this.reclaimRoots().every((r) => sent.has(r))) return "moved";
      if (out.objects > 0)
        // In place: the rewritten pack keeps its position, and holds nothing an older one does.
        // Its cut (fetch/plan.ts) stays true when only unreachable objects left: what's kept
        // links only to what's kept or to the bottom's history. Duplicates left to older packs
        // can break that, so then it has none. `merged` gains the old pack: the copy holds only its
        // objects, so a push checked against it doesn't overlap the copy (insertPack).
        this.sql.exec(
          `UPDATE packs SET key = ?, objects = ?, bytes = ?, duplicates = 0, merged = CASE WHEN merged IS NULL THEN ? ELSE merged || ',' || ? END${out.deduplicated > 0 ? ", bottom = NULL, heads = NULL" : ""} WHERE key = ?`,
          job.key,
          out.objects,
          out.bytes,
          pick,
          pick,
          pick,
        );
      else this.sql.exec("DELETE FROM packs WHERE key = ?", pick);
      // Objects only the old pack held, reached by roots that moved: held by no other pack, so
      // none overlaps; no cut. `merged` names the old pack, as the output's does.
      for (const x of out.extras)
        this.insertPack(
          x.key,
          x.objects,
          x.bytes,
          0,
          "githost",
          undefined,
          undefined,
          [pick],
        );
      this.sql.exec("DELETE FROM pack_live WHERE key = ?", pick);
      this.setMeta(
        "reclaim_gone",
        JSON.stringify([...this.reclaimed(), pick].slice(-32)),
      );
      this.setMeta(
        "reclaim_forget",
        JSON.stringify([
          ...(JSON.parse(this.meta("reclaim_forget") ?? "[]") as string[]),
          pick,
        ]),
      );
      this.sql.exec(
        "INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)",
        pick,
        now,
      );
      if (out.objects === 0)
        this.sql.exec(
          "INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)",
          job.key,
          now,
        );
      this.deleteMeta("reclaim_job");
      return "swapped";
    });
    console.log(
      `reclaim ${repo}: ${pick} → ${out.objects > 0 ? job.key : "nothing"} (${out.bytes} bytes)${extras.length > 0 ? `, and ${extras.length} extra packs of what moved roots reach` : ""}${swapped === "moved" ? ", a root moved meanwhile: collecting again" : ""}`,
    );
    if (swapped === "gone")
      return this.dropJob(
        collected,
        now,
        repo,
        reclaimStale(
          job,
          this.packList().map((p) => p.key),
        ) ?? `${pick} left the list`,
      );
    if (swapped === "moved") {
      // Collected again at once: the engine walks only the roots that moved since this call.
      this.setMeta("reclaim_retry", String(now));
      return;
    }
    // The engine serves every pack on its disk, and a read that raced the swap, still naming
    // the old pack, may have fetched it back from R2. Its copy goes, and the engine never
    // fetches it again, before any request here reads the new list. A transient failure is
    // tried once more after FORGET_RETRY_PAUSE_MS, in the same block (≤ 2 engine calls); a
    // second one is left in reclaim_forget for the next alarm turn, a minute on (the target
    // closes even that window: the engine is told of pending forgets on every call,
    // design/repo-packs.md). blockConcurrencyWhile resets the object if its callback
    // throws, so failures are caught.
    const failed = await this.ctx.blockConcurrencyWhile(async () => {
      let last: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0)
          await new Promise((r) => setTimeout(r, FORGET_RETRY_PAUSE_MS));
        try {
          await this.forgetReplaced([pick], call);
          return undefined;
        } catch (e) {
          last = (e as Error).message;
        }
      }
      return last;
    });
    if (failed !== undefined) {
      console.error(`reclaim ${repo}: ${failed}`);
      await this.alarmBy(Date.now() + RETRY_FIRST_MS);
    }
    await this.alarmBy(now + PACK_GRACE_MS);
  }

  /**
   * A job whose pack, or a pack older than it, left the list (a repack merged it): what it stored
   * in R2 goes (reclaimStale).
   */
  private dropJob(
    job: ReclaimJob,
    now: number,
    repo: string,
    why: string,
  ): void {
    this.ctx.storage.transactionSync(() => {
      for (const k of [job.key, ...job.extras])
        this.sql.exec(
          "INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)",
          k,
          now,
        );
      this.deleteMeta("reclaim_job");
    });
    console.log(`reclaim ${repo}: ${why}; ${job.key} dropped`);
  }

  /**
   * One reclaim step, at most three engine calls: retry a forget step that failed (reclaimForget),
   * else start or collect the rewrite under way or of the pack the last scan picked (rewriteStep),
   * else scan if one is due. A failure is logged and retried after RECLAIM_RETRY_MS (a rewrite's
   * after RECLAIM_POLL_MS), so a repository that can't be scanned costs one call then.
   */
  private async reclaim(): Promise<boolean> {
    const repo = this.meta("key");
    const next = this.reclaimNext();
    const now = Date.now();
    if (repo === undefined || next === null) return false;
    if (next > now) {
      await this.alarmBy(next);
      return false;
    }
    const packs = this.packList();
    const pick = reclaimPick(this.packLive(), repackMax(this.env));
    const call = (action: string, body: unknown) =>
      engineFetch(this.env, `${this.env.ENGINE_URL}/repos/${repo}/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [OBJECTS]: String(packs.reduce((a, p) => a + p.objects, 0)),
          [BYTES]: String(packs.reduce((a, p) => a + p.bytes, 0)),
        },
        body: JSON.stringify(body),
      });
    const keys = packs.map((p) => p.key);
    const key = `${repo}/${now}-${crypto.randomUUID()}.pack`;
    const pending = this.reclaimForget();
    const forget =
      pending !== undefined && pending.due <= now ? pending : undefined;
    // A rewrite under way is collected before another starts (its output is never thrown away).
    const target =
      this.reclaimJob() ??
      (pick !== undefined
        ? {
            pick,
            key,
            extras: [],
            older: keys.slice(0, Math.max(keys.indexOf(pick), 0)),
          }
        : undefined);
    let asked = false;
    try {
      const roots = this.reclaimRoots();
      if (forget !== undefined) {
        await this.forgetReplaced(forget.keys, call);
      } else if (target === undefined) {
        // A deletion or forced update while the scan runs sets it due again; an expiry asked
        // for now, reclaim_now.
        asked = this.meta("reclaim_now") === "1";
        this.setMeta("reclaim_due", "");
        this.setMeta("reclaim_now", "");
        const res = await call("scan", { packs: keys, roots });
        if (!res.ok)
          throw new Error(`scan: engine ${res.status}: ${await res.text()}`);
        const out = await res.json<{ packs: PackLive[] }>();
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM pack_live");
          for (const p of out.packs) {
            this.sql.exec(
              "INSERT INTO pack_live (key, bytes, live, unreachable, duplicates, at) VALUES (?, ?, ?, ?, ?, ?)",
              p.key,
              p.bytes,
              p.live,
              p.unreachable,
              p.duplicates,
              now,
            );
            // The may-overlap mark, settled by the exact count: no pack older than one scanned
            // can appear later (merges and pushes append), so a zero stays true.
            this.sql.exec(
              "UPDATE packs SET duplicates = ? WHERE key = ?",
              p.duplicates,
              p.key,
            );
          }
          this.setMeta("reclaim_at", String(now));
          this.setMeta("reclaim_error", "");
        });
        const v = reclaimVerdict(this.packLive(), repackMax(this.env));
        if (v.key === undefined)
          console.info(`reclaim ${repo}: settled: ${v.why}`);
      } else {
        await this.rewriteStep(target, roots, keys, call, repo, now);
      }
    } catch (e) {
      if (forget === undefined && target === undefined) {
        this.setMeta("reclaim_due", "1");
        if (asked) this.setMeta("reclaim_now", "1");
      }
      // A rewrite's job stays (reclaim_job): the engine keeps running it whether or not this call
      // came back, and the next call collects it by key.
      this.setMeta(
        "reclaim_retry",
        String(
          now +
            (this.reclaimJob() !== undefined
              ? RECLAIM_POLL_MS
              : RECLAIM_RETRY_MS),
        ),
      );
      console.error(`reclaim ${repo}: ${(e as Error).message}`);
      this.setMeta(
        "reclaim_error",
        (e instanceof Error ? e.message : String(e)).slice(0, 500),
      );
    }
    await this.scheduleReclaim();
    return true;
  }

  /**
   * Work that stores a pack before listing it is starting (a push, a merge, an API commit), and
   * may fail between the two: the orphan sweep looks once its pack would have aged.
   */
  private orphansDue(): void {
    const now = String(Date.now());
    this.setMeta("orphans_last", now);
    if (this.meta("orphans_due") !== undefined) return;
    this.setMeta("orphans_due", now);
    void this.scheduleOrphans();
  }

  private orphanAge(): number {
    const v = Number(this.env.ORPHAN_AGE_MS);
    return Number.isFinite(v) && v > 0 ? v : ORPHAN_AGE_MS;
  }

  /** When the orphan sweep's next page is due, or undefined when no pass is. */
  private orphansNext(): number | undefined {
    const due = this.meta("orphans_due");
    if (due === undefined) return undefined;
    // A pass under way pages on at once. A new one waits twice the age, so the pack of the push
    // that marked it, uploaded a little after, is past the age by then. Work marks a pass only
    // when none is due, so a busy repository lists its packs once per two ages at most.
    if (this.meta("orphans_cursor") !== undefined) return 0;
    return Number(due) + 2 * this.orphanAge();
  }

  private async scheduleOrphans(): Promise<void> {
    const next = this.orphansNext();
    if (next !== undefined) await this.alarmBy(Math.max(next, Date.now()));
  }

  /**
   * One page of the orphan sweep: one R2 list (≤ 1000 keys) under the repository's packs/ prefix.
   * A pack no row names (packs, pack_garbage, pack_releases) and older than ORPHAN_AGE_MS is one a
   * push or merge stored and never listed (its engine call or its Worker failed after the
   * upload). It goes to pack_garbage, so collectPacks deletes it after the grace, through the
   * network's ledger in a fork network, which keeps any key a fork holds.
   */
  private async orphanPage(): Promise<void> {
    const key = this.meta("key");
    const next = this.orphansNext();
    const now = Date.now();
    if (key === undefined || next === undefined) return;
    if (next > now) return this.alarmBy(next);
    const cursor = this.meta("orphans_cursor");
    const page = await this.env.packs.list({
      prefix: `packs/${key}/`,
      limit: 1000,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const named = (k: string) =>
      this.sql
        .exec(
          "SELECT 1 FROM packs WHERE key = ? UNION ALL SELECT 1 FROM pack_garbage WHERE key = ? UNION ALL SELECT 1 FROM pack_releases WHERE key = ? LIMIT 1",
          k,
          k,
          k,
        )
        .toArray().length > 0;
    // A rewrite under way stores its output (and extras) before any row names them.
    const j = this.reclaimJob();
    const job = new Set(j === undefined ? [] : [j.key, ...j.extras]);
    const old = now - this.orphanAge();
    const orphans = page.objects
      .filter((o) => o.uploaded.getTime() < old)
      .map((o) => o.key.slice("packs/".length))
      .filter((k) => validPackKey(k) && !named(k) && !job.has(k));
    this.ctx.storage.transactionSync(() => {
      // Already past the grace: nothing has read it for a day, so this turn's collection takes it.
      for (const k of orphans)
        this.sql.exec(
          "INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)",
          k,
          now - PACK_GRACE_MS,
        );
      if (page.truncated) this.setMeta("orphans_cursor", page.cursor);
      else {
        this.deleteMeta("orphans_cursor");
        // Work since the pass was marked may have left a pack too young for it: mark the next.
        const last = this.meta("orphans_last");
        const due = this.meta("orphans_due");
        if (
          last !== undefined &&
          due !== undefined &&
          Number(last) > Number(due)
        )
          this.setMeta("orphans_due", last);
        else this.deleteMeta("orphans_due");
      }
    });
    if (orphans.length > 0)
      console.log(
        `orphans ${key}: ${orphans.length} unlisted packs to collect (${orphans.slice(0, 3).join(", ")}${orphans.length > 3 ? ", …" : ""})`,
      );
    await this.scheduleOrphans();
  }

  /** Delete merged packs from R2 once no fetch can still be reading them: one batched call. */
  private async collectPacks(): Promise<void> {
    // Packs a live export snapshot lists wait for it to finish (repo/export.ts pinnedUntil).
    const pinned = exp.pinnedUntil(this.sql, Date.now());
    const due = this.sql
      .exec<{ key: string }>(
        `SELECT key FROM pack_garbage WHERE at <= ? AND ${exp.unpinned(pinned)} ORDER BY at LIMIT 1000`,
        Date.now() - PACK_GRACE_MS,
      )
      .toArray()
      .map((r) => r.key);
    if (due.length > 0) {
      // Packs may be shared with forks: the network's ledger deletes those nobody holds.
      const network = this.meta("network");
      if (network !== undefined)
        await this.env.REPO.get(
          this.env.REPO.idFromName(ledgerName(network)),
        ).releasePacks(this.meta("key") ?? "", due);
      else await deletePacks(this.env, due);
      for (const k of due)
        this.sql.exec("DELETE FROM pack_garbage WHERE key = ?", k);
    }
    const next = this.sql
      .exec<{ at: number | null }>(
        `SELECT min(at) AS at FROM pack_garbage WHERE ${exp.unpinned(pinned)}`,
      )
      .toArray()[0]?.at;
    // Pinned packs only: come back when the snapshot's day is up (dropping it earlier sets its own).
    const wake =
      next !== undefined && next !== null
        ? next + PACK_GRACE_MS
        : pinned !== null &&
            this.sql.exec("SELECT 1 FROM pack_garbage LIMIT 1").toArray()
              .length > 0
          ? pinned + 1
          : null;
    if (wake !== null) {
      await this.alarmBy(wake);
    }
  }

  // ---- search (src/search/repo.ts, docs/SEARCH.md) ----

  /**
   * This repository's part of a search (GET /search/code, /commits, /issues with `repo:`): access
   * is checked here, for the caller the Worker verified (`a`), so a `repo:` costs one call. A
   * refusal says only what the caller may know (404 for a repository it can't see). While an
   * index is still being built the answer says `incomplete`, and asks for the build: the issue
   * index's backfill from the alarm, the commit walk and code index through the search queue
   * (at most once per SEARCH_ASK_MS).
   */
  async search(a: Asker, req: rs.RepoSearchReq): Promise<rs.RepoSearchRes> {
    // V2: an agent's chain caps its role here too (its ancestors' rows, and their memberships with its own).
    const chain = a.job !== null ? [] : a.subject.chain.map((c) => c.login);
    const part = this.policy(
      a.job !== null
        ? JOB_ACTOR
        : a.subject.type === "Anonymous"
          ? null
          : a.subject.login,
      a.job !== null
        ? { run: a.job.run, job: a.job.job, att: a.job.att }
        : undefined,
      a.meter,
      chain,
    );
    // The owner's view from this DO's cache; a refusal on it asks once more, fresh (access()).
    const here = (fresh: boolean) =>
      subjectHere(
        (o, l) => this.ownerFacts(o, l, fresh, chain),
        (ids) => teamGrants(this.sql, ids),
        part,
        a,
      );
    const allowed = (h: { subject: Subject; policy: RepoPolicy | null }) =>
      req.kind === "issues"
        ? decide(h.subject, h.policy, "issues:read").ok ||
          decide(h.subject, h.policy, "pulls:read").ok
        : decide(h.subject, h.policy, "contents:read").ok;
    let h = await here(false);
    if (h.cached && !allowed(h)) h = await here(true);
    const { subject, policy } = h;
    const rate = part?.rate;
    const may = (act: Action) => decide(subject, policy, act).ok;
    const deny = (): rs.RepoSearchRes => ({
      ok: false,
      anonymous: subject.type === "Anonymous",
      rate,
    });
    const full =
      repoIdentity(this.sql)?.full_name ?? this.meta("full_name") ?? "";
    const now = Date.now();
    if (req.kind === "issues") {
      const kinds = {
        issues: req.issues && may("issues:read"),
        pulls: req.pulls && may("pulls:read"),
      };
      if (!may("issues:read") && !may("pulls:read")) return deny();
      const ready = rs.ftsReady(this.sql);
      if (!ready) await retainBy(this.ctx.storage, "search_fts", now);
      const r = rs.searchIssues(this.sql, req.q, kinds, req.page);
      return {
        ok: true,
        repo: full,
        incomplete: !ready,
        total: r.total,
        issues: r.rows,
        rate,
      };
    }
    if (!may("contents:read")) return deny();
    const head = this.headRef();
    const tip = head === undefined ? null : (this.ref(head)?.oid ?? null);
    const st = {
      key: this.meta("key") ?? null,
      packs: this.packList().map((p) => p.key),
    };
    const fork =
      this.meta("parent") !== undefined || this.meta("fork") !== undefined;
    if (req.kind === "commits") {
      const walk = rs.commitWalk(this.sql);
      const behind =
        tip !== null && (walk.indexedTip !== tip || walk.walkTip !== null);
      if (behind) await this.askSearch("commits", full, now);
      const r = rs.searchCommits(this.sql, req.q, req.page);
      return {
        ok: true,
        repo: full,
        incomplete: behind,
        total: r.total,
        commits: r.rows,
        ...st,
        rate,
      };
    }
    const m = rs.manifest(this.sql);
    const behind = tip !== null && m?.indexed !== tip;
    if (behind) await this.askSearch("code", full, now);
    return {
      ok: true,
      repo: full,
      incomplete: behind,
      manifest: m,
      empty: tip === null,
      fork,
      ...st,
      rate,
    };
  }

  /** Ask the search queue to build an index, at most once per SEARCH_ASK_MS (a push asks too). */
  private async askSearch(
    what: "code" | "commits",
    full: string,
    now: number,
  ): Promise<void> {
    const k = `search_asked_${what}`;
    if (Number(this.meta(k) ?? 0) > now - rs.SEARCH_ASK_MS) return;
    const q = (this.env as SearchEnv).SEARCH_INDEX;
    if (q === undefined || repoIdentity(this.sql) === undefined) return;
    this.setMeta(k, String(now));
    const repo = handleOf(full);
    await q
      .send(what === "code" ? { repo, at: now } : { repo, kind: "commits" })
      .catch((e: Error) =>
        console.error(`search: ask ${what} ${full}: ${e.message}`),
      );
  }

  /** The commit walk's state (the search consumer's, src/search/consumer.ts). */
  commitWalk(): rs.CommitWalk {
    return rs.commitWalk(this.sql);
  }

  /** One step of the commit walk (rs.addCommitPage), compare-and-swap. */
  addCommitPage(
    walkTip: string,
    frontier: string[],
    commits: EngineCommit[],
  ): { ok: boolean; added: number; walk: rs.CommitWalk } {
    return this.ctx.storage.transactionSync(() =>
      rs.addCommitPage(this.sql, walkTip, frontier, commits),
    );
  }

  /** The code index's manifest. */
  codeManifest(): rs.Manifest | undefined {
    return rs.manifest(this.sql);
  }

  /** Replace the code index's manifest if it is still at `expected` (rs.swapManifest). */
  async swapCodeManifest(
    expected: string | null,
    next: {
      indexed: string;
      segments: rs.Segment[];
      stats: Record<string, number> | null;
    },
    drop: string[],
    fresh: string[],
  ) {
    const r = this.ctx.storage.transactionSync(() =>
      rs.swapManifest(this.sql, Date.now(), expected, next, drop, fresh),
    );
    // The garbage still in its grace period goes when it ends (sweep), whether or not another
    // index run comes: a force-pushed file's text must not stay in R2 (search-keeps-pushed-away-text).
    const at = rs.nextGarbage(this.sql);
    if (at !== null) await this.alarmBy(at);
    return r;
  }

  // ---- refs and packs ----

  state(): {
    refs: RefRow[];
    head: string | null;
    packs: string[];
    key: string | null;
  } {
    // refs/pull/<n>/head is every pull request's head, as on GitHub; derived, never stored.
    const refs = this.sql
      .exec<RefRow>(
        `SELECT name, oid, peeled FROM ${LIVE_REFS} UNION ALL SELECT 'refs/pull/' || id || '/head', head, NULL FROM reviews ORDER BY name`,
      )
      .toArray();
    const packs = this.sql
      .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
      .toArray()
      .map((p) => p.key);
    return {
      refs,
      head: this.headRef() ?? null,
      packs,
      key: this.meta("key") ?? null,
    };
  }

  /**
   * `state()` narrowed to what resolving `names` needs (code/engine.ts `resolveRef`): HEAD, the
   * packs and key, and only the ref rows a name can resolve to: the name itself, refs/heads/ and
   * refs/tags/ under it, HEAD's target (for null), and for an abbreviated id one row per distinct
   * commit it prefixes (two at most: enough to tell unique from ambiguous). Indexed reads, so a
   * read costs the same at 100,000 refs as at 10. Pull heads (refs/pull/<n>/head) resolve too.
   */
  stateFor(
    names: (string | null)[],
    hooksFor?: string,
  ): {
    refs: RefRow[];
    head: string | null;
    packs: string[];
    key: string | null;
    /** Push hooks on a move of `hooksFor` (pushhooks/write.ts), when asked; null: none judge it. */
    hooks?: MergeHooks | null;
  } {
    const head = this.headRef();
    const rows = new Map<string, RefRow>();
    const add = (r: RefRow | undefined) => {
      if (r !== undefined) rows.set(r.name, r);
    };
    const named = (n: string): RefRow | undefined => {
      const pull = /^refs\/pull\/(\d+)\/head$/.exec(n);
      if (pull !== null) {
        const h = this.sql
          .exec<{ head: string }>(
            "SELECT head FROM reviews WHERE id = ?",
            Number(pull[1]),
          )
          .toArray()[0];
        return h === undefined
          ? undefined
          : { name: n, oid: h.head, peeled: null };
      }
      return this.sql
        .exec<RefRow>("SELECT name, oid, peeled FROM refs WHERE name = ?", n)
        .toArray()[0];
    };
    for (const name of names.slice(0, 8)) {
      // An empty name resolves to nothing (no ref is named "", and it isn't an id).
      const ref = name ?? head;
      if (ref === undefined) continue;
      for (const n of [ref, `refs/heads/${ref}`, `refs/tags/${ref}`])
        add(named(n));
      if (/^[0-9a-f]{7,39}$/.test(ref)) {
        const hit = `substr(coalesce(peeled, oid), 1, ${ref.length}) = ?`;
        for (const r of this.sql
          .exec<RefRow>(
            `SELECT name, oid, peeled FROM (
               SELECT name, oid, peeled FROM ${LIVE_REFS} WHERE ${hit}
               UNION ALL SELECT 'refs/pull/' || id || '/head', head, NULL FROM reviews WHERE substr(head, 1, ${ref.length}) = ?
             ) GROUP BY coalesce(peeled, oid) LIMIT 2`,
            ref,
            ref,
          )
          .toArray())
          add(r);
      }
    }
    if (head !== undefined) add(named(head));
    const packs = this.sql
      .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
      .toArray()
      .map((p) => p.key);
    return {
      refs: [...rows.values()].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      ),
      head: head ?? null,
      packs,
      key: this.meta("key") ?? null,
      ...(hooksFor !== undefined ? { hooks: this.mergeHooks(hooksFor) } : {}),
    };
  }

  /**
   * What an engine fetch needs: the live packs and the annotated tags (oid, peeled), not every
   * branch; and the oids of the refs a `deepen-not` names (`deepenNot`), or git's refusal.
   */
  fetchState(
    deepenNot: string[] = [],
    incremental?: { wants: string[]; haves: string[]; done: boolean },
  ): {
    packs: string[];
    tags: { oid: string; peeled: string }[];
    deepenNot: { oids: string[] } | { error: string };
    /** The newest packs the client can take whole, when `incremental` asked and there are some (fetch/plan.ts). */
    stream?: StreamPlan | undefined;
  } {
    if (incremental !== undefined) {
      const stream = planStream(
        this.packCuts(),
        incremental.wants,
        incremental.haves,
      );
      // A round before `done` can only say "ready" about a have it acknowledges.
      if (
        stream !== undefined &&
        (incremental.done || stream.common.length > 0)
      )
        return { packs: [], tags: [], deepenNot: { oids: [] }, stream };
    }
    return {
      deepenNot: resolveDeepenNot(deepenNot, (name) =>
        name === "HEAD"
          ? this.headRef() !== undefined
            ? this.cur(this.headRef()!)
            : undefined
          : this.sql
              .exec<{ oid: string }>(
                "SELECT oid FROM refs WHERE name = ?",
                name,
              )
              .toArray()[0]?.oid,
      ),
      packs: this.sql
        .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
        .toArray()
        .map((p) => p.key),
      tags: this.sql
        .exec<{ oid: string; peeled: string }>(
          `SELECT oid, peeled FROM ${LIVE_REFS} WHERE peeled IS NOT NULL ORDER BY name`,
        )
        .toArray(),
    };
  }

  /**
   * HEAD's target: the default branch set by PATCH /repos/:o/:r while it exists; otherwise main,
   * master, the first branch by name. A few indexed lookups, whatever the number of refs.
   */
  private headRef(): string | undefined {
    const has = (n: string) =>
      this.sql.exec("SELECT 1 FROM refs WHERE name = ?", n).toArray().length >
      0;
    const chosen = this.meta("default_branch");
    if (chosen !== undefined && has(chosen)) return chosen;
    for (const n of ["refs/heads/main", "refs/heads/master"])
      if (has(n)) return n;
    // '0' follows '/': every name under refs/heads/, in order.
    return this.sql
      .exec<{ name: string }>(
        "SELECT name FROM refs WHERE name >= 'refs/heads/' AND name < 'refs/heads0' ORDER BY name LIMIT 1",
      )
      .toArray()[0]?.name;
  }

  /**
   * Refs after `after` in name order, at most `limit`, with every pull request's derived
   * refs/pull/<n>/head merged in (as `state()` lists them), and without the internal
   * refs/reviews/<n> (the same heads, under the name clients don't see). The filter sits inside
   * the page's LIMIT, so keyset paging on the refs index stays exact.
   */
  private refsAfter(after: string, limit: number): RefRow[] {
    return this.sql
      .exec<RefRow>(
        `SELECT name, oid, peeled FROM (
           SELECT * FROM (SELECT name, oid, peeled FROM refs WHERE name > ?1 AND name < 'refs/archive/' ORDER BY name LIMIT ?2)
           UNION ALL
           SELECT * FROM (SELECT name, oid, peeled FROM refs WHERE name > ?3 AND name NOT LIKE 'refs/reviews/%' ORDER BY name LIMIT ?2)
           UNION ALL
           SELECT * FROM (SELECT 'refs/pull/' || id || '/head' AS name, head AS oid, NULL AS peeled FROM reviews WHERE name > ?1 ORDER BY name LIMIT ?2)
         ) ORDER BY name LIMIT ?2`,
        after,
        limit,
        // The page past the kept tips starts after the later of `after` and the archive's end, as
        // one bound: SQLite ranges the index on one lower bound, so two would scan every kept tip.
        after > ARCHIVE_END ? after : ARCHIVE_END,
      )
      .toArray();
  }

  /**
   * The ref advertisement (v0 info/refs, or a v2 ls-refs answer), streamed a page of
   * ADVERTISE_PAGE refs at a time, so neither this DO nor the Worker holds the ref list: memory is
   * flat in the number of refs, and the Worker makes one call. HEAD and the first page are read
   * together; a repository with more refs than a page is read page by page, so a push landing
   * mid-stream may show on later pages only (as with a fetch racing a push).
   */
  advertisement(
    o: { service: string; capabilities: string[] } | { lsRefs: string[] },
  ): ReadableStream<Uint8Array> {
    let after = "";
    let first = true;
    let head: RefRow | null = null;
    return new ReadableStream<Uint8Array>(
      {
        pull: (ctl) => {
          // A page with no ref under ls-refs' prefixes encodes to nothing; read on until a page
          // has bytes (a pull that enqueues nothing is not pulled again) or the list ends.
          for (;;) {
            if (first) {
              const name = this.headRef();
              head =
                name === undefined
                  ? null
                  : { name, oid: this.cur(name), peeled: null };
            }
            const refs = this.refsAfter(after, ADVERTISE_PAGE);
            const last = refs.length < ADVERTISE_PAGE;
            const page =
              "lsRefs" in o
                ? lsRefsPage({ args: o.lsRefs, head, refs, first, last })
                : advertisePage({
                    service: o.service,
                    capabilities: o.capabilities,
                    head,
                    refs,
                    first,
                    last,
                  });
            first = false;
            const lastRef = refs.at(-1);
            if (lastRef !== undefined) after = lastRef.name;
            if (page.length > 0) ctl.enqueue(page);
            if (last) return ctl.close();
            if (page.length > 0) return;
          }
        },
      },
      { highWaterMark: 0 },
    );
  }

  /**
   * Record an accepted pack. `known` lists the packs the engine checked it against: if any
   * other pack was recorded since, the two may share objects, so the new one is marked as
   * possibly holding duplicates (the streamed clone path then stays off until a repack).
   */
  /** Record a pack stored in R2 (RPC), and schedule a repack if the live packs need one. */
  async addPack(
    key: string,
    objects: number,
    bytes: number,
    duplicates: number,
    agent: string,
    known?: string[],
    commits?: string[],
    by?: Actor,
    session: string | null = null,
    cut?: PackCut,
  ): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.insertPack(key, objects, bytes, duplicates, agent, known, cut);
      const a = by ?? { repo: "", name: agent, kind: "agent" as const };
      const now = Date.now();
      prov.recordCommits(this.sql, commits ?? [], a, null, now, session);
    });
    await this.reportStorage();
    await this.scheduleRepack();
    await this.scheduleReclaim();
  }

  private insertPack(
    key: string,
    objects: number,
    bytes: number,
    duplicates: number,
    agent: string,
    known: string[] | undefined,
    cut?: PackCut,
    merged?: string[],
  ): void {
    // Objects an earlier pack holds, by the engine's exact count: overlap a merge drops only while
    // both packs are under the cap, so the reclaim scan is due (on its daily cadence) to measure it.
    if (duplicates > 0) this.setMeta("reclaim_due", "1");
    if (known !== undefined) {
      // A pack recorded since the engine's check may share objects with this one; not a repack's
      // output whose merged packs were all checked against (it holds only their objects).
      const seen = new Set(known);
      const keys = this.sql
        .exec<{ key: string; merged: string | null }>(
          "SELECT key, merged FROM packs",
        )
        .toArray();
      if (
        keys.some(
          (p) =>
            !seen.has(p.key) &&
            (p.merged === null ||
              !splitOids(p.merged).every((k) => seen.has(k))),
        )
      )
        duplicates = Math.max(duplicates, 1);
    }
    this.sql.exec(
      "INSERT INTO packs (key, objects, bytes, duplicates, agent, at, bottom, heads, merged) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      key,
      objects,
      bytes,
      duplicates,
      agent,
      Date.now(),
      cut !== undefined && duplicates === 0 ? cut.bottom.join(",") : null,
      cut !== undefined && duplicates === 0 ? cut.heads.join(",") : null,
      merged !== undefined ? merged.join(",") : null,
    );
  }

  /**
   * What receive-pack needs before the engine call, in one read: the live packs, and the default
   * branch with its tip (what a new branch's changed paths are compared against: overlap.rs).
   */
  pushStart(): PushStart {
    this.orphansDue();
    const ref = this.headRef();
    const registration = ph.readRegistration(this.sql);
    return {
      packs: this.packList(),
      head: ref === undefined ? null : { ref, oid: this.cur(ref) },
      ...(registration !== null ? { hooks: registration } : {}),
    };
  }

  // ---- push hooks (src/pushhooks/; program project/hooks) ----

  /** register.ts's JavaScript, for the Loader on a cold isolate (one call); undefined: not the current bundle. */
  pushHookBundle(bundle: string): string | undefined {
    return ph.readBundle(this.sql, bundle);
  }

  /** A refused push's hook runs (a push that goes ahead records them with its CAS). One call. */
  pushHookRuns(agent: string, runs: PushHookRun[]): void {
    ph.recordRuns(this.sql, agent, runs, Date.now());
  }

  /**
   * A `pushed` reaction's job for push event `seq` to `ref` (pushhooks/pushed.ts): the
   * registration, its code, packs, and the hooks that match and haven't reacted yet; null: none.
   * One call.
   */
  pushedJob(seq: number, ref: string): PushedJob | null {
    const reg = ph.readRegistration(this.sql);
    const key = this.meta("key");
    if (reg === null || reg.bundle === null || key === undefined) return null;
    const done = ph.pushedApplied(this.sql, seq);
    const hooks = pushedHooks(reg, ref).filter(
      (i) => !done.has(reg.hooks[i]?.name ?? ""),
    );
    const code = ph.readBundle(this.sql, reg.bundle);
    const files = this.fileGroups(seq);
    // Hooks left to react, or their comments on issue files left to commit (a retry after
    // pushedDone, before pushedFiles finished).
    if ((hooks.length === 0 || code === undefined) && files.length === 0)
      return null;
    return {
      key,
      packs: this.packList().map((p) => p.key),
      reg,
      code: code ?? "",
      hooks: code === undefined ? [] : hooks,
      files,
      pulls: this.pullsOf(ref),
    };
  }

  /** Open pull requests from `ref` (in this repository) or into it, newest first (e.pulls). DO SQL only. */
  private pullsOf(ref: string): PushedPull[] {
    const short = (r: string) => r.replace(/^refs\/heads\//, "");
    return this.sql
      .exec<{
        number: number;
        title: string;
        head_ref: string | null;
        target: string;
        draft: number;
      }>(
        `SELECT i.number, i.title, r.head_ref, r.target, r.draft FROM reviews r JOIN issues i ON i.number = r.id
         WHERE i.state = 'open' AND ((r.head_ref = ? AND r.head_repo IS NULL) OR r.target = ?)
         ORDER BY i.number DESC LIMIT ?`,
        ref,
        ref,
        PUSHED_PULLS,
      )
      .toArray()
      .map((p) => ({
        number: p.number,
        title: p.title,
        head: p.head_ref === null ? `pull/${p.number}/head` : short(p.head_ref),
        base: short(p.target),
        draft: p.draft === 1,
      }));
  }

  /** Event `seq`'s comments on issue files waiting to be committed, by branch, with the paths they'd write. */
  private fileGroups(seq: number): FileGroup[] {
    const head = this.headRef();
    const by = new Map<string, FileGroup>();
    for (const f of ph.pendingFiles(this.sql, seq)) {
      const g = by.get(f.ref) ?? {
        ref: f.ref,
        toDefault: f.ref === head,
        paths: [],
      };
      g.paths.push(commentPath(f.path, HOOK_ACTOR, new Date(f.at), 1));
      by.set(f.ref, g);
    }
    return [...by.values()];
  }

  /**
   * Apply a `pushed` reaction's checked effects and record its runs, each hook at most once per
   * event (a retry, or an attempt overlapping a slow one, finds it taken and applies nothing).
   * Comments are written as the hooks' identity on the pusher's push; notices go out as an event
   * notify settles. One call.
   */
  async pushedDone(
    u: { seq: number; ref: string; old: string; new: string },
    pusher: { name: string; kind: string },
    runs: CheckedReaction[],
  ): Promise<FileGroup[]> {
    const now = Date.now();
    const repo = this.meta("name") ?? "";
    const bundle = ph.readRegistration(this.sql)?.bundle ?? null;
    const hookActor: Actor = {
      repo,
      name: HOOK_ACTOR,
      kind: "agent",
      owner: pusher.name,
    };
    this.ctx.storage.transactionSync(() => {
      const witnessed: PushHookRun[] = [];
      for (const r of runs) {
        if (!ph.takePushed(this.sql, u.seq, r.hook, now)) continue;
        const failed: string[] = [];
        for (const [i, e] of r.effects.entries())
          if (e.kind === "comment") {
            const n = "pull" in e.on ? e.on.pull : e.on.issue;
            const body = `${e.body}\n\n<sub>register.ts's hook ${r.hook}, on ${pusher.name}'s push</sub>`;
            try {
              // An issue file (a number no database issue holds): a commit, queued for
              // pushedFiles, which the job calls once the pusher's authority is checked.
              if (
                !("pull" in e.on) &&
                issues.issueRow(this.sql, n) === undefined
              ) {
                record.recordFirst(this.sql);
                const path = record.numberedFile(this.sql, n);
                if (path === null) throw new Error("issue not found");
                const t = convRead.issueTarget(this.sql, path);
                const ref = t?.ref ?? this.headRef();
                if (ref === undefined) throw new Error("issue not found");
                if (
                  ph.pendingFiles(this.sql, u.seq).length >=
                  ph.PUSHED_FILE_COMMENTS
                )
                  throw new Error(
                    `at most ${ph.PUSHED_FILE_COMMENTS} comments on issue files a push`,
                  );
                ph.queueFile(this.sql, {
                  seq: u.seq,
                  hook: r.hook,
                  i,
                  n,
                  path,
                  ref,
                  body,
                  pusher: pusher.name,
                  push_ref: u.ref,
                  old: u.old,
                  new: u.new,
                  at: now,
                });
                continue;
              }
              // GitHub's way: a pull request is an issue too, but {pull: n} means one.
              if ("pull" in e.on && issues.issueRow(this.sql, n)?.pull !== 1)
                throw new Error("not a pull request");
              issues.addComment(this.db, hookActor, n, body, now);
            } catch (err) {
              failed.push(
                `#${n}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else {
            const to = e.to.filter((l) => l !== pusher.name);
            if (to.length === 0) continue;
            this.emit(
              hookActor,
              "githost.hook_notice",
              {
                hook: r.hook,
                text: e.text,
                ref: u.ref,
                after: u.new,
                by: pusher.name,
                notify: {
                  subject: {
                    type: "Hook",
                    path: `${r.hook}|${e.key}`,
                    title: e.text,
                    // The owner's too: an acceptance repository's name is bare (emit()).
                    url: `/${repo.includes("/") ? repo : `acceptance/${repo}`}/commit/${u.new}`,
                  },
                  participants: to.map((login) => ({
                    login,
                    reason: "hook",
                    state: {
                      now: { [`said:${r.hook}`]: e.text },
                      was: { [`said:${r.hook}`]: "" },
                    },
                  })),
                },
              },
              now,
            );
          }
        witnessed.push({
          ref: u.ref,
          old: u.old,
          new: u.new,
          hook: r.hook,
          event: "pushed",
          outcome:
            failed.length > 0 && r.outcome === "pass" ? "threw" : r.outcome,
          message:
            failed.length > 0
              ? `couldn't comment on ${failed.join("; ")}`.slice(0, 2000)
              : r.message,
          ms: r.ms,
          bundle,
        });
      }
      ph.recordRuns(this.sql, pusher.name, witnessed, now);
    });
    await this.flush();
    return this.fileGroups(u.seq);
  }

  /**
   * Commit event `seq`'s queued comments on `ref`'s issue files, one commit as the hooks' identity
   * (a write route like any: the default branch's hooks judge it, and its push sets off no
   * `pushed` hook: by_hook). `refused`: why the pusher may not write them (the job checked their
   * grants), or null. Whatever can't be written is recorded on the hook's runs; the rows go either
   * way. A failure that may pass on a retry throws, and the rows stay for the job's retry. One
   * commit: commitFiles' ceiling.
   */
  async pushedFiles(
    seq: number,
    ref: string,
    refused: string | null,
  ): Promise<void> {
    const rows = ph.pendingFiles(this.sql, seq).filter((f) => f.ref === ref);
    const first = rows[0];
    if (first === undefined) return;
    const now = Date.now();
    const fail = (why: string) => {
      ph.recordRuns(
        this.sql,
        first.pusher,
        rows.map((f) => ({
          ref: f.push_ref,
          old: f.old,
          new: f.new,
          hook: f.hook,
          event: "pushed" as const,
          outcome: "threw" as const,
          message: `couldn't comment on #${f.n} (${f.path}): ${why}`.slice(
            0,
            2000,
          ),
          ms: 0,
          bundle: ph.readRegistration(this.sql)?.bundle ?? null,
        })),
        now,
      );
      ph.dropFiles(this.sql, seq, ref);
    };
    if (refused !== null) return fail(refused);
    if (matchesAny(ref, readMeta(this.sql)?.protected ?? []))
      return fail(
        `${ref} is protected: issue files there change by pull request`,
      );
    const actor: Actor = {
      repo: this.meta("name") ?? "",
      name: HOOK_ACTOR,
      kind: "agent",
      owner: first.pusher,
    };
    const enc = new TextEncoder();
    // A name taken meanwhile is the next (conversations/routes.ts create), at most 3 tries.
    for (let k = 1; k <= 3; k++) {
      const s = this.stateFor([ref]);
      const tip = s.refs.find((r) => r.name === ref)?.oid ?? null;
      if (tip === null) return fail(`${ref} is gone`);
      // Two comments on one issue take two names: its own count among the rows.
      const edits = rows.map((f, j) => ({
        path: commentPath(
          f.path,
          HOOK_ACTOR,
          new Date(f.at),
          k + rows.slice(0, j).filter((g) => g.path === f.path).length,
        ),
        content: enc.encode(commentText(f.body)),
        base: null,
      }));
      const r = await this.conversationCommit(actor, {
        ref,
        expect: tip,
        edits,
        message: `Comment on ${rows.map((f) => `#${f.n}`).join(", ")} by register.ts's hook ${[...new Set(rows.map((f) => f.hook))].join(", ")}, on ${first.pusher}'s push\n`,
      });
      if ("ok" in r) {
        ph.dropFiles(this.sql, seq, ref);
        return;
      }
      // A name taken, or the branch moved: read it again and take the next names.
      if (r.conflict !== undefined) continue;
      // Refused (a hook, a check): recorded. Anything else may pass later: the job retries.
      if (r.status < 500) return fail(r.error);
      throw new Error(`couldn't commit comments on issue files: ${r.error}`);
    }
    return fail("the names for these comment files are taken");
  }

  /** Admit and count one registering push (store.ts REGISTERING_PER_DAY). One call. */
  pushHookRegistering(): ph.Registering {
    return ph.admitRegistering(this.sql, Date.now());
  }

  /** The newest hook runs (older than `before`), newest first (≤ 101), the registration, and today's registrations. One call. */
  pushHookRunList(
    limit: number,
    before?: number,
  ): {
    registration: Registration | null;
    runs: ph.RunRow[];
    registering: { count: number; limit: number; resets: number };
  } {
    return {
      registration: ph.readRegistration(this.sql),
      runs: ph.listRuns(this.sql, limit, before),
      registering: ph.registeringToday(this.sql, Date.now()),
    };
  }

  /** The index step's emit (overlap/store.ts): as the pusher, in this repository. */
  private readonly overlapEmit: ov.Emit = (p, type, payload, at) =>
    this.emit(
      {
        repo: this.meta("name") ?? "",
        name: p.name,
        kind: p.kind as Kind,
        // Rows queued before ids were nullable say 0 for none (actorId).
        ...(actorId({ id: p.id ?? null, login: p.name, type: "User" }) !== null
          ? { id: p.id! }
          : {}),
        owner: p.owner ?? null,
      },
      type,
      payload,
      at,
    );

  /** The live packs with their cuts (fetch/plan.ts), oldest first. */
  private packCuts(): CutRow[] {
    return this.sql
      .exec<{
        key: string;
        objects: number;
        bytes: number;
        duplicates: number;
        bottom: string | null;
        heads: string | null;
      }>(
        "SELECT key, objects, bytes, duplicates, bottom, heads FROM packs ORDER BY seq",
      )
      .toArray()
      .map(({ bottom, heads, ...p }) => ({
        ...p,
        cut:
          bottom === null
            ? undefined
            : { bottom: splitOids(bottom), heads: splitOids(heads ?? "") },
      }));
  }

  packList(): PackRow[] {
    return this.sql
      .exec<PackRow>(
        "SELECT key, objects, bytes, duplicates FROM packs ORDER BY seq",
      )
      .toArray();
  }

  private cur(ref: string): string {
    return (
      this.sql
        .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref)
        .toArray()[0]?.oid ?? ZERO_ID
    );
  }

  /**
   * Keep `oid`, the tip `ref` had, as refs/archive/<ref>/<stamp>[-n]. Inside the update's
   * transaction; the update's own ref_log row records it (its `old`). A tag's peeled id goes with it.
   */
  private archiveTip(ref: string, oid: string, now: number): void {
    const base =
      ARCHIVE_PREFIX + ref.slice("refs/".length) + "/" + archiveStamp(now);
    const peeled =
      this.sql
        .exec<{ peeled: string | null }>(
          "SELECT peeled FROM refs WHERE name = ? AND oid = ?",
          ref,
          oid,
        )
        .toArray()[0]?.peeled ?? null;
    // Several replacements of one ref in one second take -2, -3, …: one existence check each.
    let name = base;
    for (
      let n = 2;
      this.sql.exec("SELECT 1 FROM refs WHERE name = ?", name).toArray()
        .length > 0;
      n++
    )
      name = `${base}-${String(n)}`;
    this.sql.exec("INSERT INTO refs VALUES (?, ?, ?)", name, oid, peeled);
    const due = now + RESTORE_WINDOW_DAYS * 86_400_000;
    this.keptDue = Math.min(this.keptDue ?? due, due);
  }

  /**
   * When the earliest tip kept since the last flush expires: archiveTip runs inside a synchronous
   * transaction, so flush() arms the expiry pass ("archive_expiry") once the transaction is done.
   * A rolled-back transaction leaves it set, and the pass then finds nothing to expire.
   */
  private keptDue: number | undefined;

  /** Apply one checked update and record it in the log and the event log. Inside a transaction. */
  private apply(
    a: Actor,
    u: Update,
    reason: Reason,
    now: number,
    quiet = false,
  ): void {
    // What this update may have left unreachable: the reclaim scan is due (frozen-pack rewrite).
    const replaces =
      u.old !== ZERO_ID && (u.new === ZERO_ID || u.forced !== false);
    if (u.new === ZERO_ID || replaces) this.setMeta("reclaim_due", "1");
    // Whatever protection says, a replaced tip is kept (a rule can be relaxed, then force-pushed).
    if (replaces && keepsTips(u.ref)) this.archiveTip(u.ref, u.old, now);
    if (u.new === ZERO_ID) {
      this.sql.exec("DELETE FROM refs WHERE name = ?", u.ref);
      // A deleted branch is no longer anyone's work (overlap/store.ts).
      if (u.ref.startsWith("refs/heads/")) ov.forgetRef(this.sql, u.ref);
    } else
      this.sql.exec(
        "INSERT OR REPLACE INTO refs VALUES (?, ?, ?)",
        u.ref,
        u.new,
        u.peeled ?? null,
      );
    this.sql.exec(
      "INSERT INTO ref_log (agent, ref, old, new, at, kind, reason, agent_id, owner, owner_id, session, chain) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      a.name,
      u.ref,
      u.old,
      u.new,
      now,
      a.kind,
      reason,
      ...prov.refLogProvenance(a, configuredOrigin(this.env)),
    );
    // A push of very many refs emits events for a bounded few (quietRefs): the rest update, logged.
    if (!quiet) this.emitRefUpdate(a, u, reason, now);
    // Their mergeability was computed against the old tip: it's computed again, in bounded
    // pages through the collab queue (pulls/mergeable.ts), and the index says "unknown" meanwhile.
    this.sql.exec(
      "UPDATE reviews SET dirty = dirty + 1 WHERE target = ? AND state != 'merged'",
      u.ref,
    );
    mergeable.baseMoved(this.sql, a, u.ref, u.new, now);
    // Pull requests opened from this branch follow it.
    pulls.trackBranch(this.db, a, u.ref, u.new, now);
    // The record summary is computed again (repo/record.ts; armed by the next flush).
    if (u.ref.startsWith("refs/heads/")) record.bumpRecordGen(this.sql);
    // A base that moved may clear an auto-merge's last blocker (strict: behind).
    automerge.autoMergeDueWhere(
      this.sql,
      { target: u.ref },
      now,
      actorOf(a.name, a.kind, a.id ?? null),
    );
    // A merge queue's base that moved outside the queue: its groups are built again (one
    // indexed read when the ref has no queue).
    queue.baseMoved(this.db, u.ref, u.new, now);
  }

  /**
   * GitHub's events for a ref update: `push` always (with our `reason`: push, merge or review),
   * and `create` / `delete` for branches and tags.
   */
  /** A fork branch's pull requests into its network (pulls/forks.ts), for the push event. */
  /** `pushed_hooks: true` when a `pushed` hook matches the ref; `by_hook` on a hook's own write. */
  private pushedFlag(
    a: Actor,
    u: Update,
  ): { pushed_hooks?: true; by_hook?: true } {
    if (a.name === HOOK_ACTOR) return { by_hook: true };
    const reg = ph.readRegistration(this.sql);
    return reg !== null && pushedHooks(reg, u.ref).length > 0
      ? { pushed_hooks: true }
      : {};
  }

  private outgoingPulls(u: Update): {
    outgoing_pulls?: { base: string; base_key: string; number: number }[];
  } {
    if (u.new === ZERO_ID || !u.ref.startsWith("refs/heads/")) return {};
    const rows = this.sql
      .exec<{ base: string; base_key: string; number: number }>(
        "SELECT base, base_key, number FROM outgoing_pulls WHERE ref = ? ORDER BY base, number LIMIT ?",
        u.ref,
        FORK_PULLS_LISTED,
      )
      .toArray();
    return rows.length > 0 ? { outgoing_pulls: rows } : {};
  }

  private emitRefUpdate(a: Actor, u: Update, reason: Reason, at: number): void {
    // A pull request's internal head ref: its pull_request event says it (opened, synchronize),
    // and clients never see the ref (refs/pull/<n>/head is theirs). The ref log keeps the move.
    if (u.ref.startsWith("refs/reviews/")) return;
    const created = u.old === ZERO_ID;
    const deleted = u.new === ZERO_ID;
    this.emit(
      a,
      "push",
      {
        ref: u.ref,
        before: u.old,
        after: u.new,
        created,
        deleted,
        forced: null,
        base_ref: null,
        compare: "",
        commits: [],
        head_commit: deleted
          ? null
          : {
              id: u.new,
              ...(u.author !== undefined ? { author: u.author } : {}),
            },
        pusher: { name: a.name, email: null },
        reason,
        // Ours: provenance (docs/api/record.md "Provenance"): who pushed (by id), for whom, the push's
        // session option, and its commits' trailer sessions (≤20).
        provenance: prov.pushEventProvenance(
          a,
          deleted ? null : this.pushing,
          configuredOrigin(this.env),
        ),
        // Ours: the repository's default branch after this update (search indexes only it).
        default_branch: this.headRef()?.replace(/^refs\/heads\//, "") ?? null,
        // Ours: false when the new tip has no `.github/workflows/*.yml|*.yaml` (the engine looked
        // at receive), so CI starts no runner for it (ci/trigger.ts); absent when not known.
        ...(u.workflows === undefined ? {} : { has_workflows: u.workflows }),
        // Ours: past the first MAX_PUSH_WORKFLOWS refs of its push, no workflow runs (ci/trigger.ts).
        ...(this.runless.has(u.ref) ? { workflows_skipped: true } : {}),
        // Ours: this fork branch's pull requests into the network, so the router hands the push
        // to collab's consumer (pulls/consumer.ts), which re-syncs them FORK_PULLS_FOLLOWED per
        // invocation. At most FORK_PULLS_LISTED, which keeps the envelope small.
        ...this.outgoingPulls(u),
        // Ours: the repository's `pushed` hooks react to it (pushhooks/pushed.ts), so the router
        // hands it to their queue. A hook's own write never sets it: hooks can't loop.
        ...this.pushedFlag(a, u),
      },
      at,
    );
    const m = /^refs\/(heads|tags)\/(.+)$/.exec(u.ref);
    if (m === null || (!created && !deleted)) return;
    const ref_type = m[1] === "heads" ? "branch" : "tag";
    const payload: Record<string, unknown> = {
      ref: m[2],
      ref_type,
      pusher_type: "user",
    };
    if (created)
      Object.assign(payload, {
        master_branch: (this.headRef() ?? "refs/heads/main").replace(
          /^refs\/heads\//,
          "",
        ),
        description: null,
      });
    this.emit(a, created ? "create" : "delete", payload, at);
  }

  /**
   * Compare-and-swap each ref; with `atomic`, all succeed or none do. Returns an error per ref or null.
   * `actor` may be a bare agent name (attributed as an agent; no event is emitted without a repo).
   */
  async update(
    actor: string | Actor,
    updates: Update[],
    atomic: boolean,
    pack?: NewPack,
    pushed?: prov.PushProvenance,
    hooks?: { admin: boolean; adminOnly: string | null },
  ): Promise<{ ref: string; error: string | null }[]> {
    // Push hooks (pushhooks/write.ts) on a write route's one ref (the API's branch deletion, a
    // fork's sync): judged as a push of it would be. A deletion carries no changes, so no engine
    // call; a move, one; a Loader call when a hook matches.
    let pushHooks: PushHooksWrite | undefined;
    const u = updates[0];
    const reg = ph.readRegistration(this.sql);
    const head = this.headRef();
    if (
      hooks !== undefined &&
      updates.length === 1 &&
      u !== undefined &&
      writeJudged(reg, u.ref, head, u.new === ZERO_ID ? [] : [".githost"])
    ) {
      const key = this.meta("key");
      if (key === undefined) throw new Error("repository not found");
      const headTip = head === undefined ? undefined : this.cur(head);
      const v = await judgeWrite(
        {
          env: this.env,
          repoKey: key,
          reg,
          packs: [
            ...this.packList().map((p) => p.key),
            ...(pack !== undefined ? [pack.key] : []),
          ],
          update: { ref: u.ref, old: u.old, new: u.new },
          head:
            head === undefined || headTip === undefined
              ? null
              : { ref: head, oid: headTip },
          pusher: {
            name: typeof actor === "string" ? actor : actor.name,
            kind: typeof actor === "string" ? "User" : actor.kind,
          },
          admin: hooks.admin,
          // No path grants are checked on these routes (pushhooks/write.ts adminOnly).
          hooksGranted: false,
          adminOnly: hooks.adminOnly,
          registering: async () => ph.admitRegistering(this.sql, Date.now()),
          bundleCode: (bundle) => {
            const code = ph.readBundle(this.sql, bundle);
            return code === undefined
              ? Promise.reject(new Error("the registration changed meanwhile"))
              : Promise.resolve(code);
          },
        },
        u.new === ZERO_ID ? {} : undefined,
      );
      if (v.refused !== null) {
        if (v.write !== undefined)
          ph.recordRuns(this.sql, v.write.agent, v.write.runs, Date.now());
        return [{ ref: u.ref, error: v.refused }];
      }
      pushHooks = v.write;
    }
    return (
      await this.push(
        actor,
        updates,
        atomic,
        pack,
        pushed,
        undefined,
        pushHooks,
      )
    ).results;
  }

  /**
   * update(), and for receive-pack the overlaps of the pushed paths with other branches' work
   * (overlap/store.ts lookup: DO SQL reads inside the same transaction, no subrequest).
   */
  async push(
    actor: string | Actor,
    updates: Update[],
    atomic: boolean,
    pack?: NewPack,
    pushed?: prov.PushProvenance,
    within?: () => void,
    pushHooks?: PushHooksWrite,
  ): Promise<{
    results: { ref: string; error: string | null }[];
    overlaps: ov.PushOverlap[];
    unsaid?: PushUnsaid | undefined;
  }> {
    return await this.updateNow(
      actor,
      updates,
      atomic,
      pack,
      pushed,
      within,
      pushHooks,
    );
  }

  /**
   * The push being applied (its option and trailer sessions), for its push events. Set and cleared
   * around the apply loop in updateNow(), inside its transactionSync, so nothing else can read it:
   * set across the push's later awaits (its outbox flush), it gave its sessions to a merge or a
   * release tag that landed meanwhile (program issues/do-repo-provenance-field.md).
   */
  private pushing: prov.PushProvenance | null = null;
  /** The refs of the push being applied whose events start no workflow runs (runlessRefs). */
  private runless = new Set<string>();

  private async updateNow(
    actor: string | Actor,
    updates: Update[],
    atomic: boolean,
    pack: NewPack | undefined,
    pushed: prov.PushProvenance | undefined,
    /** Runs in the same transaction once every update has applied (commitFiles: the mirror). */
    within: (() => void) | undefined,
    /** Push hooks: the runs to record, and the registration, written only if its ref updates. */
    pushHooks: PushHooksWrite | undefined,
  ): Promise<{
    results: { ref: string; error: string | null }[];
    overlaps: ov.PushOverlap[];
    unsaid?: PushUnsaid | undefined;
  }> {
    const a: Actor =
      typeof actor === "string"
        ? { repo: this.meta("name") ?? "", name: actor, kind: "agent" }
        : actor;
    const overlaps: ov.PushOverlap[] = [];
    const rewritten = new Set(this.reclaimed());
    const done = this.ctx.storage.transactionSync(() => {
      const checked = updates.map((u) => {
        const cur = this.cur(u.ref);
        if (u.packs?.some((k) => rewritten.has(k)) === true)
          return {
            u,
            result: {
              ref: u.ref,
              error: "stale info (packs were rewritten meanwhile; push again)",
            },
          };
        if (cur !== u.old) {
          return {
            u,
            result: {
              ref: u.ref,
              error:
                cur === ZERO_ID
                  ? "stale info (ref was deleted)"
                  : "stale info (fetch first)",
            },
          };
        }
        return { u, result: { ref: u.ref, error: null as string | null } };
      });
      const results = checked.map((c) => c.result);
      // The updates that go ahead, in their order.
      const applied = checked
        .filter((c) => c.result.error === null)
        .map((c) => c.u);
      const allOk = results.every((r) => r.error === null);
      // Push hooks: every run is witnessed, whatever the CAS decides; the registration a push
      // makes takes effect only with its default-branch update.
      if (pushHooks !== undefined)
        ph.writePushHooks(
          this.sql,
          pushHooks,
          (ref) => (!atomic || allOk) && applied.some((u) => u.ref === ref),
          Date.now(),
        );
      if (atomic && !allOk) {
        return {
          results: results.map((r) => ({
            ref: r.ref,
            error: r.error ?? "atomic push failed",
          })),
          recorded: false,
        };
      }
      const now = Date.now();
      // The pushed pack becomes visible with the first ref that needs it, in the same
      // transaction; a push whose updates are all refused leaves no pack behind.
      if (pack !== undefined && applied.length > 0) {
        this.insertPack(
          pack.key,
          pack.objects,
          pack.bytes,
          pack.duplicates,
          pack.agent,
          pack.known,
          pack.cut,
        );
      }
      const quiet = quietRefs(applied, this.headRef());
      const runless = runlessRefs(applied, this.headRef(), quiet);
      this.runless = runless;
      this.pushing = pushed ?? null;
      try {
        for (const u of applied)
          this.apply(a, u, u.reason ?? "push", now, quiet.has(u.ref));
      } finally {
        this.runless = new Set();
        this.pushing = null;
      }
      const quietTags = [...quiet].filter((r) => r.startsWith("refs/tags/"));
      const unsaid: PushUnsaid = {
        tags: quietTags.length,
        refs: quiet.size - quietTags.length,
        runs: runless.size,
        unchecked: applied.filter(
          (u) =>
            u.ref.startsWith("refs/heads/") &&
            u.new !== ZERO_ID &&
            u.edited === undefined &&
            (u.paths === undefined ||
              u.paths.paths === null ||
              u.paths.truncated === true),
        ).length,
      };
      if (within !== undefined && allOk) within();
      if (
        pack?.commits !== undefined &&
        pack.commits.length > 0 &&
        applied.length > 0
      ) {
        const seq = this.sql
          .exec<{ seq: number }>("SELECT max(seq) AS seq FROM ref_log")
          .one().seq;
        prov.recordCommits(
          this.sql,
          pack.commits,
          a,
          seq,
          now,
          prov.actorSession(a, configuredOrigin(this.env)),
        );
      }
      // Pull requests following a pushed branch keep the push's sessions (their summary).
      if (pushed !== undefined)
        for (const u of applied)
          prov.recordPullSessions(this.sql, u.ref, a, pushed, now);
      // Overlap: the pushed paths, looked up for the pusher's `remote:` lines and left for the
      // alarm's index step (one row per ref; the engine answers ≤ 21 refs per push).
      const head = this.headRef() ?? null;
      // Whether the alarm has overlap or watch work from this push.
      let recorded = false;
      for (const u of applied) {
        if (u.paths === undefined) continue;
        const kind = ov.wantsPaths(u.ref, head, u.new);
        if (kind === undefined) continue;
        ov.record(
          this.sql,
          a,
          u.ref,
          u.old,
          u.new,
          u.paths,
          kind === "watch",
          now,
        );
        recorded = true;
        const o =
          kind === "index" && u.paths.paths !== null
            ? ov.lookup(this.sql, u.ref, u.paths.paths, a.name)
            : undefined;
        if (o !== undefined) overlaps.push(o);
      }
      // Watches (watches/store.ts): what each update changed against its old tip (the engine's
      // paths and the ones it set back to the default branch's, or a server-side commit's edits),
      // left for the alarm's watch step when anyone watches the ref.
      for (const u of applied) {
        const changed =
          u.edited ??
          (u.paths?.paths !== undefined && u.paths.paths !== null
            ? [...u.paths.paths, ...(u.paths.reverted ?? [])]
            : null);
        const oids =
          u.edited !== undefined
            ? u.editedOids
            : u.paths !== undefined
              ? ov.oidsOf(u.paths)
              : undefined;
        if (wt.pend(this.sql, a, u.ref, head, u.old, u.new, changed, now, oids))
          recorded = true;
      }
      return { results, recorded, unsaid };
    });
    if (done.recorded) await retainBy(this.ctx.storage, "overlap", Date.now());
    await this.mirrorDue();
    await this.flush();
    if (pack !== undefined) await this.scheduleRepack();
    await this.scheduleReclaim();
    return {
      results: done.results,
      overlaps,
      ...("unsaid" in done ? { unsaid: done.unsaid } : {}),
    };
  }

  // ---- server-side commits (program projects/platform/notebooks/conversations.md, "W as a product") ----

  private committer: cg.Committer | null = null;
  private commits: Promise<unknown> = Promise.resolve();

  /**
   * One commit of file edits on `ref`, made here: the caller is its author, committer and pusher.
   * The trees on the edited paths come from the tree mirror (DO SQL) when it describes the tip,
   * else from the engine (one `dirs` call). The objects are built in wasm (crates/commit
   * commit.rs) and put to R2 as one pack. Then one transaction does the compare-and-swap, the pack
   * row, the ref with its log row and events, provenance, and the mirror. Commits are serialized
   * per repository.
   *
   * The compare-and-swap is per file: if the branch has moved past `expect`, the commit is rebuilt
   * on the new tip as long as each edited file is still the blob its `base` names. An edit with no
   * `base` needs the branch at `expect`. A conflict changes nothing and returns what's there now.
   * Permission, protection and rate limits are the caller's (code/files.ts), as for a push.
   */
  async commitFiles(a: Actor, req: CommitRequest): Promise<CommitResult> {
    this.orphansDue();
    const run = this.commits.then(() => this.commitNow(a, req));
    this.commits = run.catch(() => {});
    return run;
  }

  private async commitNow(a: Actor, req: CommitRequest): Promise<CommitResult> {
    if (!validRefName(req.ref) || !req.ref.startsWith("refs/heads/"))
      return {
        error: "a commit goes on a branch: refs/heads/<name>",
        status: 422,
      };
    if (req.edits.length === 0) return { error: "no edits", status: 422 };
    if (req.edits.length > COMMIT_MAX_EDITS)
      return {
        error: `at most ${COMMIT_MAX_EDITS} files per commit; push larger changes with git`,
        status: 422,
      };
    const size = req.edits.reduce((n, e) => n + (e.content?.length ?? 0), 0);
    if (size > COMMIT_MAX_BYTES)
      return {
        error: `at most ${COMMIT_MAX_BYTES} bytes of content per commit; push larger changes with git`,
        status: 413,
      };
    const storageKey = this.meta("key");
    if (storageKey === undefined)
      return { error: "repository not found", status: 404 };
    this.committer ??= new cg.Committer();
    const paths = req.edits.map((e) => e.path);
    const head = this.headRef();
    if (req.ref === head && tm.enable(this.sql, head))
      await retainBy(this.ctx.storage, "tree_mirror", Date.now());
    // Push hooks (pushhooks/write.ts): judged as a push of this commit would be, when anything
    // could judge it; the registration is the one the default branch carries at each try.
    const judging = writeJudged(
      ph.readRegistration(this.sql),
      req.ref,
      head,
      paths,
    );
    const tries = judging ? JUDGED_TRIES : COMMIT_TRIES;
    for (let attempt = 0; attempt < tries; attempt++) {
      const tip = this.cur(req.ref);
      const expect = req.expect ?? ZERO_ID;
      // A new branch starts from `from`, and only while it doesn't exist; without `from`, only as
      // the first commit of an empty repository.
      if (req.from !== undefined && tip !== ZERO_ID)
        return {
          error: `${req.ref.slice("refs/heads/".length)} exists: commit to it, or name a new branch`,
          status: 422,
        };
      if (
        req.from === undefined &&
        tip === ZERO_ID &&
        (expect !== ZERO_ID ||
          (head !== undefined && this.cur(head) !== ZERO_ID) ||
          this.sql.exec(`SELECT 1 FROM ${LIVE_REFS} LIMIT 1`).toArray().length >
            0)
      )
        return {
          error: `no branch ${req.ref.slice("refs/heads/".length)}: start it with from (a branch or commit to start at)`,
          status: 404,
        };
      // Before "has moved": a missing branch is a 404 above, never a moved tip.
      if (tip !== expect && req.edits.some((e) => e.base === undefined))
        return {
          conflict: { tip, paths: [] },
          error: `${req.ref} has moved to ${tip}; read it again`,
          status: 409,
        };
      const parent = tip === ZERO_ID ? (req.from ?? null) : tip;
      // The directories on the edited paths at the tip: the mirror's rows, or the engine's.
      let dirs: Record<string, cg.Row[]> = {};
      let raw: Record<string, Uint8Array> = {};
      const onMirror =
        parent !== null &&
        req.ref === head &&
        tm.current(this.sql, head, parent);
      if (onMirror) {
        const r = tm.read(this.sql, tm.dirsOn(paths));
        dirs = r.dirs;
        raw = r.raw;
        // A large directory read as rows is spliced from now on: encode it once, and its new
        // bytes are stored with the commit.
        for (const d of r.cache) {
          const rows = dirs[d];
          if (rows === undefined)
            throw new Error(`tree mirror cached ${d} without its rows`);
          raw[d] = this.committer.encode(rows);
          delete dirs[d];
        }
      } else if (parent !== null) {
        const res = await engineFetch(
          this.env,
          `${this.env.ENGINE_URL}/repos/${storageKey}/dirs`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({
              packs: this.packList().map((p) => p.key),
              commit: parent,
              dirs: tm.dirsOn(paths),
            }),
          },
        );
        const j = await res.json<{
          dirs?: Record<string, cg.Row[] | null> | undefined;
          error?: string | undefined;
        }>();
        if (!res.ok || j.dirs === undefined)
          return req.from !== undefined && tip === ZERO_ID
            ? {
                error: `from: ${req.from} isn't a commit here (${j.error ?? res.status})`,
                status: 422,
              }
            : { error: `engine: ${j.error ?? res.status}`, status: 502 };
        for (const [d, rows] of Object.entries(j.dirs))
          if (rows !== null) dirs[d] = rows;
      }
      const now = Date.now();
      const who = {
        ...gitIdentity({ login: a.name, id: a.id }, noreplyHost(this.env)),
        time: Math.floor(now / 1000),
      };
      const built = this.committer.files(
        {
          parent,
          dirs,
          edits: req.edits.map((e) => ({
            path: e.path,
            ...(e.mode !== undefined ? { mode: e.mode } : {}),
            ...(e.base !== undefined ? { base: e.base } : {}),
          })),
          author: who,
          committer: who,
          message: req.message,
        },
        req.edits.map((e) => e.content),
        raw,
      );
      if ("conflicts" in built)
        return {
          conflict: { tip, paths: built.conflicts },
          error: `changed since you read it: ${built.conflicts.map((c) => c.path).join(", ")}`,
          status: 409,
        };
      if ("refused" in built) return { error: built.refused, status: 422 };
      const { out, pack, trees } = built;
      const key = `${storageKey}/${now}-${crypto.randomUUID()}.pack`;
      await this.env.packs.put(packKey(key), pack);
      const known = this.packList().map((p) => p.key);
      // Push hooks see the commit before the branch moves, as they would a push of it: stored
      // first, so the engine reads it; a refusal leaves nothing but the witnessed runs.
      let pushHooks: PushHooksWrite | undefined;
      if (judging) {
        const headTip = head === undefined ? undefined : this.cur(head);
        const v = await judgeWrite({
          env: this.env,
          repoKey: storageKey,
          reg: ph.readRegistration(this.sql),
          packs: [...known, key],
          update: { ref: req.ref, old: tip, new: out.commit },
          head:
            head === undefined || headTip === undefined
              ? null
              : { ref: head, oid: headTip },
          pusher: { name: a.name, kind: a.kind },
          admin: req.admin === true,
          hooksGranted: req.hooksGranted === true,
          adminOnly: null,
          registering: async () => ph.admitRegistering(this.sql, Date.now()),
          bundleCode: (bundle) => {
            const code = ph.readBundle(this.sql, bundle);
            return code === undefined
              ? Promise.reject(new Error("the registration changed meanwhile"))
              : Promise.resolve(code);
          },
        });
        if (v.refused !== null) {
          await deletePacks(this.env, [key]).catch(() => {});
          if (v.write !== undefined)
            ph.recordRuns(this.sql, v.write.agent, v.write.runs, Date.now());
          return { error: v.refused, status: 422 };
        }
        pushHooks = v.write;
      }
      const [r] = (
        await this.push(
          a,
          [
            {
              ref: req.ref,
              old: tip,
              new: out.commit,
              // The commit's parent is the tip it replaces: a fast-forward, nothing to keep.
              forced: false,
              author: { name: a.name, email: who.email, username: a.name },
              edited: req.edits.map((e) => e.path),
              editedOids: editedOids(req.edits, dirs, raw, out.blobs),
            },
          ],
          true,
          {
            key,
            objects: out.objects,
            bytes: out.pack_bytes,
            duplicates: 0,
            agent: a.name,
            known,
            commits: [out.commit],
          },
          undefined,
          () => {
            // Still the mirror's branch and tip: across this commit's awaits the default branch may
            // have moved and the alarm begun a rebuild, whose rows these mustn't enter (program
            // issues/do-tree-mirror-advance.md). Otherwise the mirror stays stale for the alarm.
            if (
              onMirror &&
              this.headRef() === req.ref &&
              tm.current(this.sql, req.ref, parent)
            )
              tm.advance(this.sql, out.commit, out.upserts, out.removes, trees);
          },
          pushHooks,
        )
      ).results;
      if (r === undefined)
        throw new Error("push answered no result for its one update");
      if (r.error === null) {
        return {
          ok: {
            commit: out.commit,
            tree: out.tree,
            old: tip,
            blobs: Object.fromEntries(out.blobs),
            tries: attempt + 1,
          },
        };
      }
      // Nothing was recorded: the pack goes. Lost the race to a push that landed during the put:
      // build again on the new tip (the bases decide whether that's allowed).
      await deletePacks(this.env, [key]).catch(() => {});
      if (!r.error.startsWith("stale info"))
        return { error: r.error, status: 422 };
    }
    return { error: `${req.ref} is busy; try again`, status: 409 };
  }

  /** Schedule the mirror's alarm pass when the default branch moved under it. */
  private async mirrorDue(): Promise<void> {
    const head = this.headRef();
    if (
      tm.stale(
        this.sql,
        head ?? null,
        head === undefined ? null : this.cur(head),
      )
    )
      await retainBy(this.ctx.storage, "tree_mirror", Date.now());
  }

  /** One page of the mirror's rebuild (an engine `tree-delta` call). Returns when it's next due. */
  private async mirrorPass(now: number): Promise<number | undefined> {
    const head = this.headRef() ?? null;
    const tip = head === null ? null : this.cur(head);
    const want = this.ctx.storage.transactionSync(() =>
      tm.due(this.sql, head, tip === ZERO_ID ? null : tip),
    );
    if (want === null) return undefined;
    const res = await engineFetch(
      this.env,
      `${this.env.ENGINE_URL}/repos/${this.meta("key")}/tree-delta`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          packs: this.packList().map((p) => p.key),
          from: want.from,
          to: want.to,
          after: want.after,
          limit: tm.PAGE_ROWS,
        }),
      },
    );
    const j = await res.json<{
      dirs?: [string, cg.Row[] | null][] | undefined;
      next?: string | null | undefined;
      error?: string | undefined;
    }>();
    const dirs = j.dirs;
    if (!res.ok || dirs === undefined)
      throw new Error(`tree-delta: ${j.error ?? res.status}`);
    const done = this.ctx.storage.transactionSync(() =>
      tm.applyPage(this.sql, dirs, j.next ?? null),
    );
    // Another page, or the tip moved again while this rebuild ran: due now. Else nothing to do.
    if (!done) return now;
    return tm.stale(this.sql, head, tip) ? now : undefined;
  }

  /** The tree mirror's state (GET /api/admin/repos/{r}/tree-mirror: tests and measurements). */
  treeMirror(): ReturnType<typeof tm.stats> {
    return tm.stats(this.sql);
  }

  /** The acceptance log: every ref update, in order. */
  log(): LogEntry[] {
    return this.sql
      .exec<LogEntry>("SELECT agent, ref, old, new FROM ref_log ORDER BY seq")
      .toArray();
  }

  /** The log for the API, newest first. */
  history(limit: number, before: number | null, ref: string | null = null) {
    type Row = {
      seq: number;
      agent: string;
      kind: Kind;
      ref: string;
      old: string;
      new: string;
      at: number;
      reason: Reason;
      agent_id: number | null;
      owner: string | null;
      owner_id: number | null;
      session: string | null;
      chain: string | null;
    };
    return (
      this.sql
        .exec<Row>(
          // One ref's history reads ref_log_ref (ref, seq); the whole log, its key.
          `SELECT seq, agent, kind, ref, old, new, at, reason, agent_id, owner, owner_id, session, chain FROM ref_log WHERE ${ref !== null ? "ref = ?3 AND " : ""}seq < ?1 ORDER BY seq DESC LIMIT ?2`,
          before ?? Number.MAX_SAFE_INTEGER,
          limit,
          ...(ref !== null ? [ref] : []),
        )
        .toArray()
        // Ours (provenance): who by id, for whom, and the push's session option; and the tip the
        // update kept, if it kept one and it's still kept (docs/api/archived-refs.md).
        .map(({ owner, owner_id, chain, ...r }) => ({
          ...r,
          on_behalf_of: owner !== null ? { login: owner, id: owner_id } : null,
          chain: prov.chainJson(prov.parseChain(chain)),
          archived:
            r.old === ZERO_ID ? null : this.keptName(r.ref, r.old, r.at),
        }))
    );
  }

  summary(): RepoSummaryRow {
    const r = this.sql
      .exec<{ agent: string; ref: string; at: number }>(
        "SELECT agent, ref, at FROM ref_log WHERE reason != 'review' ORDER BY seq DESC LIMIT 1",
      )
      .toArray()[0];
    const refs = this.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${LIVE_REFS} WHERE name NOT LIKE 'refs/reviews/%'`,
      )
      .one().n;
    const openReviews = this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM reviews WHERE state IN ('open', 'approved')",
      )
      .one().n;
    return {
      head: this.headRef() ?? null,
      refs,
      updatedAt: r?.at ?? null,
      lastPush: r ?? null,
      openReviews,
      description: this.meta("description") ?? null,
      parentId: this.forkInfo().parentId,
    };
  }

  /**
   * GitHub's repository settings (PATCH /repos/:o/:r): the description ("" clears it) and the
   * default branch, which must exist ("no branch" otherwise). One `repository edited` event with
   * GitHub's `changes`, which also brings the index's head up to date.
   */
  async editRepo(
    p: {
      description?: string | null | undefined;
      defaultBranch?: string | undefined;
    },
    by: Actor,
  ): Promise<"ok" | "no branch"> {
    const ref =
      p.defaultBranch === undefined
        ? undefined
        : `refs/heads/${p.defaultBranch}`;
    if (
      ref !== undefined &&
      this.sql.exec("SELECT 1 FROM refs WHERE name = ?", ref).toArray()
        .length === 0
    )
      return "no branch";
    await this.accessChange(
      by,
      () => {
        const changes: Record<string, { from: string | null }> = {};
        if (p.description !== undefined) {
          const from = this.meta("description");
          // "" clears it, as null does.
          const to =
            p.description === null || p.description === ""
              ? undefined
              : p.description;
          if (from !== to) {
            changes.description = { from: from ?? null };
            if (to === undefined)
              this.sql.exec("DELETE FROM meta WHERE k = 'description'");
            else this.setMeta("description", to);
          }
        }
        if (ref !== undefined) {
          const from = this.headRef();
          if (from !== ref) {
            changes.default_branch = {
              from: from?.replace(/^refs\/heads\//, "") ?? null,
            };
            this.setMeta("default_branch", ref);
            record.bumpRecordGen(this.sql);
          }
        }
        return changes;
      },
      (changes) =>
        Object.keys(changes).length > 0
          ? { type: "repository", action: "edited", payload: { changes } }
          : null,
    );
    return "ok";
  }

  /**
   * Provenance per commit (provenance/store.ts): the stored pusher, owner and session, for at
   * most MAX_JOIN oids. One call, inside the Repo DO call a route already makes for pushedBy.
   */
  provenance(oids: string[]): Record<string, prov.ProvRow> {
    return prov.provenanceRows(this.sql, oids);
  }

  /**
   * GET …/provenance/{ref}: resolve the ref (stateFor's narrow read) and read the commit's
   * stored provenance in the same call, so the route makes one Repo DO call and one engine call.
   */
  provenanceAt(ref: string) {
    const state = this.stateFor([ref]);
    const r = resolveRef(state, ref);
    return {
      state,
      resolved: r,
      row:
        r === undefined
          ? undefined
          : prov.provenanceRows(this.sql, [r.oid])[r.oid],
    };
  }

  /**
   * Attach a session to commits by API (POST …/provenance/sessions): all or nothing, in one
   * transaction; open pull requests whose head is one of them keep it in their summary. Emits a
   * `provenance` event (githost's own type) so the attachment has its own audit trail.
   */
  async attachSessions(
    a: Actor,
    who: { id: number | null; admin: boolean },
    oids: string[],
    session: string,
  ): Promise<prov.AttachResult> {
    const out = this.ctx.storage.transactionSync(() => {
      const r = prov.attachSessions(this.sql, who, oids, session);
      if (!r.ok) return r;
      const owner = a.owner ?? null;
      const now = Date.now();
      const heads = this.sql
        .exec<{ id: number }>(
          // Every one: ≤ MAX_ATTACH commits, each the head of one open pull per base (local rows).
          "SELECT r.id FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head IN (SELECT value FROM json_each(?)) AND i.state = 'open'",
          JSON.stringify(oids),
        )
        .toArray();
      for (const { id } of heads)
        prov.addPullSessions(this.sql, id, [[session, "api"]], a, now);
      this.emit(
        a,
        "provenance",
        {
          action: "session_attached",
          session,
          commits: oids,
          owner:
            owner !== null ? { login: owner, id: a.ownerId ?? null } : null,
        },
        now,
      );
      return r;
    });
    await this.flush();
    return out;
  }

  /** For each oid, the first log entry that made a ref point at it. */
  /**
   * For each commit, the push or merge that brought it in: its agent, its ref-log `seq` (null
   * for a push that opened a review) and time. Falls back to the first ref update to the commit.
   */
  pushedBy(
    oids: string[],
  ): Record<
    string,
    { agent: string; at: number; seq: number | null; ref: string | null }
  > {
    type By = { agent: string; at: number; seq: number | null };
    const out: Record<
      string,
      { agent: string; at: number; seq: number | null; ref: string | null }
    > = {};
    for (const oid of oids) {
      const stored = this.sql
        .exec<By>("SELECT agent, at, seq FROM commit_pushes WHERE oid = ?", oid)
        .toArray()[0];
      if (stored !== undefined) {
        out[oid] = {
          ...stored,
          ref: prov.pushedRef(this.sql, oid, stored.seq),
        };
        continue;
      }
      // No row: the first ref update to it, whose ref pointed at it.
      const r = this.sql
        .exec<By & { ref: string }>(
          "SELECT agent, at, seq, ref FROM ref_log WHERE new = ? ORDER BY seq LIMIT 1",
          oid,
        )
        .toArray()[0];
      if (r !== undefined) out[oid] = r;
    }
    return out;
  }

  // ---- reviews: the pull requests refs/for pushes open (pulls/store.ts) ----

  private review(id: number): ReviewRow | undefined {
    return pulls.review(this.sql, id);
  }

  /**
   * A push to `refs/for/<branch>`: update the author's open pull request for (target, topic),
   * or open one. Stores the head under `refs/reviews/<id>`.
   */
  async propose(
    a: Actor,
    p: {
      target: string;
      topic: string;
      head: string;
      title: string;
      description: string | null;
      reason: "push" | "api";
      association?: Association | undefined;
    },
  ): Promise<{ review: ReviewRow; created: boolean }> {
    const out = await this.tx((db, now) =>
      pulls.propose(
        db,
        a,
        {
          title: p.title,
          body: p.description,
          target: p.target,
          topic: p.topic,
          head: p.head,
          reason: p.reason,
          ...(p.association !== undefined
            ? { association: p.association }
            : {}),
        },
        now,
      ),
    );
    if ("error" in out) throw new Error(out.error);
    const review = this.review(out.ok.id);
    // Closed or deleted between its write and this read.
    if (review === undefined) throw new Error(`review ${out.ok.id} not found`);
    return { review, created: out.ok.created };
  }

  /**
   * A push's refs/for refs, all in one transaction (git.ts receivePack): each opens or updates
   * its review; if one is refused, none is (the error names it). The caller bounds the list
   * (MAX_REVIEW_REFS).
   */
  async proposeMany(
    a: Actor,
    ps: {
      target: string;
      topic: string;
      head: string;
      title: string;
      description: string | null;
      reason: "push" | "api";
      association?: Association | undefined;
      paths?: ov.PushPaths | undefined;
    }[],
  ): Promise<{ id: number; created: boolean; overlap?: ov.PushOverlap }[]> {
    const out = await this.tx((db, now) =>
      ps.map((p) => {
        const r = pulls.propose(
          db,
          a,
          {
            title: p.title,
            body: p.description,
            target: p.target,
            topic: p.topic,
            head: p.head,
            reason: p.reason,
            ...(p.association !== undefined
              ? { association: p.association }
              : {}),
          },
          now,
        );
        // A refs/for pull request's paths (overlap/store.ts), indexed as refs/pull/<n>/head.
        if (p.paths === undefined) return r;
        const ref = `refs/pull/${r.id}/head`;
        // Against the target's tip (the engine's answer for refs/for/<default>), so no `before`.
        ov.record(this.sql, a, ref, ZERO_ID, p.head, p.paths, false, now);
        const o =
          p.paths.paths !== null
            ? ov.lookup(this.sql, ref, p.paths.paths, a.name)
            : undefined;
        return o !== undefined ? { ...r, overlap: o } : r;
      }),
    );
    if ("error" in out) throw new Error(out.error);
    return out.ok;
  }

  // ---- watches (watches/store.ts) ----

  /** PUT /repos/:o/:r/watches/:id: the watch as stored, or why not. */
  watchPut(
    login: string,
    id: string,
    ref: string,
    paths: string[],
  ): wt.PutResult {
    return this.ctx.storage.transactionSync(() =>
      wt.put(this.sql, login, id, ref, paths, Date.now()),
    );
  }

  /** DELETE /repos/:o/:r/watches/:id: whether it was there. */
  watchRemove(login: string, id: string): boolean {
    return this.ctx.storage.transactionSync(() =>
      wt.remove(this.sql, login, id),
    );
  }

  /** GET /repos/:o/:r/watches[/:id]: the caller's watches here, or one. */
  watchesOf(login: string, id: string | null): wt.Watch[] {
    if (id === null) return wt.mine(this.sql, login);
    const w = wt.get(this.sql, login, id);
    return w !== undefined ? [w] : [];
  }

  /** GET /repos/:o/:r/overlaps (overlap/store.ts): ≤ 50 rows, by ref or path. */
  overlaps(
    q: { ref?: string; path?: string },
    limit?: number,
  ): { hits: ov.Hit[]; more: boolean } {
    return ov.overlapPage(this.sql, q, limit);
  }

  /**
   * The base's protection rule evaluated for pull request `n` and caller `who` (pulls/gate.ts):
   * blockers with hints, approvals, mergeable_state. No subrequests.
   */
  gate(n: number, who: Who, methods: Methods | null = null): Gate | undefined {
    const t = this.sql
      .exec<{ target: string }>("SELECT target FROM reviews WHERE id = ?", n)
      .toArray()[0];
    if (t === undefined) return undefined;
    const tip = this.cur(t.target);
    return gate(this.sql, n, who, tip === ZERO_ID ? null : tip, methods);
  }

  /**
   * Everything a merge needs before the engine's merge, in one call (pulls/merge.ts): the base
   * tip, the packs, and the gate for `who`. `checked` comes from the engine's dry run when the
   * first call said `needEngine` (strict checks not known for this head and tip, or code owners
   * pending): its code owners are noted (and requested) first, then the gate looks again. A
   * blocked pull request's auto-merge is no longer due, so a later change may queue it again.
   */
  async prepareMerge(
    n: number,
    who: Who,
    head: string,
    checked: {
      tip: string;
      methods: Methods;
      owners: Owners | null;
    } | null = null,
  ): Promise<{
    tip: string | null;
    packs: string[];
    gate: Gate;
    needEngine: { owners: boolean } | null;
    sessions: string[];
    /** The base is the default branch (the hooks rule of a merger's path check). */
    toDefault: boolean;
    /** Push hooks (pushhooks/write.ts): what the engine's merge answers them with; null: none. */
    hooks: MergeHooks | null;
  } | null> {
    const t = this.sql
      .exec<{ target: string; head: string }>(
        "SELECT target, head FROM reviews WHERE id = ?",
        n,
      )
      .toArray()[0];
    if (t === undefined || t.head !== head) return null;
    const cur = this.cur(t.target);
    const tip = cur === ZERO_ID ? null : cur;
    if (checked !== null && checked.owners !== null && checked.tip === tip)
      await this.noteCheck(n, {
        head,
        tip: checked.tip,
        mergeable: "unknown",
        conflicts: null,
        size: null,
        owners: checked.owners,
      });
    const g = gate(
      this.sql,
      n,
      who,
      tip,
      checked !== null && checked.tip === tip ? checked.methods : null,
    );
    if (g === undefined) return null;
    const ownersPending = g.blockers.some(
      (b) =>
        b.rule === "require_code_owner_reviews" &&
        b.reason === "code owners pending",
    );
    const needEngine =
      checked === null &&
      tip !== null &&
      ((g.strict && !g.checked) || ownersPending)
        ? { owners: ownersPending }
        : null;
    if (needEngine === null && g.blockers.length > 0)
      this.sql.exec("UPDATE reviews SET auto_merge_due = NULL WHERE id = ?", n);
    const packs = this.sql
      .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
      .toArray()
      .map((p) => p.key);
    // Provenance: the pull's stored sessions, which a squash appends as trailers (≤20).
    return {
      tip,
      packs,
      gate: g,
      needEngine,
      sessions: prov.pullSessionUrls(this.sql, n),
      toDefault: t.target === this.headRef(),
      hooks: this.mergeHooks(t.target),
    };
  }

  /** Push hooks on a merge into `target`: judged when anything could judge it (writeJudged), with
   * `.githost/` taken as changed on the default branch (the engine's merge answers whether it is). */
  private mergeHooks(target: string): MergeHooks | null {
    const reg = ph.readRegistration(this.sql);
    const head = this.headRef();
    if (!writeJudged(reg, target, head, [".githost"])) return null;
    const tip = head === undefined ? ZERO_ID : this.cur(head);
    return {
      reg,
      ref: target,
      ...(reg !== null ? { spec: specHeader(reg) } : {}),
      ...(head !== undefined
        ? { head: tip === ZERO_ID ? [head] : [head, tip] }
        : {}),
    };
  }

  /**
   * Move the target from `old` to `merged` (CAS), attributed to the merger, and mark the
   * review merged. Fails if the review changed (`head` no longer current) or the target moved.
   * `requireApproval` (the reviews rule; default): state approved at this head.
   */
  async merge(
    a: Actor,
    id: number,
    m: {
      head: string;
      old: string;
      merged: string;
      method: pulls.MergeMethod;
      requireApproval?: boolean | undefined;
      who?: Who | undefined;
      methods?: Methods | null | undefined;
      rewritten?: [string, string][] | undefined;
    },
    pushHooks?: PushHooksWrite,
  ): Promise<{
    error: "stale" | "not approved" | "changed" | "blocked" | null;
    review: ReviewRow | undefined;
    blockers?: Blocker[];
  }> {
    this.orphansDue();
    const target = pulls.review(this.sql, id)?.target;
    const intoDefault = target !== undefined && target === this.headRef();
    const { rewritten, ...mm } = m;
    const out = await this.tx((db, now) => {
      const r = pulls.mergePull(
        db,
        a,
        id,
        { ...mm, requireApproval: mm.requireApproval ?? true, intoDefault },
        now,
      );
      // Provenance, in the transaction that moves the base: a rebase's new commits carry their
      // originals' sessions (origin = the original; the merger pushed them), and a squash commit
      // is marked as one (its trailers show `via: "squash"`).
      if (r.error === null) {
        const seq = this.sql
          .exec<{ seq: number }>("SELECT max(seq) AS seq FROM ref_log")
          .one().seq;
        if (
          m.method === "rebase" &&
          rewritten !== undefined &&
          rewritten.length > 0
        )
          prov.recordRewrites(this.sql, rewritten, a, seq, now);
        if (m.method === "squash") prov.markSquash(this.sql, m.merged);
      }
      // Push hooks: the runs are witnessed whatever the CAS decides; a registration lands with it.
      if (pushHooks !== undefined)
        ph.writePushHooks(this.sql, pushHooks, () => r.error === null, now);
      return r;
    });
    if ("error" in out)
      return { error: "not approved", review: this.review(id) };
    // Blocked at the last look: an auto-merge waits for the next change to queue it again.
    if (out.ok.error === "blocked")
      this.sql.exec(
        "UPDATE reviews SET auto_merge_due = NULL WHERE id = ?",
        id,
      );
    return out.ok;
  }

  // ---- issues and pull requests (issues/, pulls/): reads for the API, and one write entry ----

  /** The pull request merged as `oid` (its merge commit), if any: collab's consumer, on a push. */
  mergedPullAt(oid: string): { number: number; head: string } | null {
    return (
      this.sql
        .exec<{ number: number; head: string }>(
          "SELECT id AS number, head FROM reviews WHERE merged_oid = ? AND state = 'merged' LIMIT 1",
          oid,
        )
        .toArray()[0] ?? null
    );
  }

  /**
   * A version of everything stored here, read in the same call as the data: it changes whenever
   * any row does (SQLite's total_changes() on this object's one connection) and on every restart
   * (`boot`). Collab's polled GETs give it to conditional() (api/v3.ts) and answer 304 before the
   * expensive part. Coarse (any write anywhere in the repository changes it), never stale.
   */
  version(): string {
    return `${this.boot}.${this.totalChanges() - this.rateChanges}`;
  }

  private totalChanges(): number {
    return this.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  }

  /** Rows the rate counters changed since boot: left out of version(), so counting a job's requests doesn't end every 304. */
  private rateChanges = 0;

  /** Run a rate-counter write, keeping its changes out of version(). Expired jobs' counters go first. */
  private rated<T>(fn: () => T): T {
    const before = this.totalChanges();
    try {
      this.sql.exec(
        "DELETE FROM rate WHERE k LIKE 'job:%' AND reset <= ?",
        Math.floor(Date.now() / 1000),
      );
      return fn();
    } finally {
      this.rateChanges += this.totalChanges() - before;
    }
  }

  /** A job token's conditional request that answered 200 after all: its 1, afterwards. */
  chargeJobLate(
    job: { run: number; job: number; att: number },
    resource: Resource,
    cost: number,
  ): void {
    const limits = limitsOf(this.env);
    this.rated(() =>
      chargeLate(this.sql, {
        limits,
        caps: null,
        tokenId: null,
        resource,
        cost,
        prefix: jobRateKey(job),
        jobLimit: limits.job,
      }),
    );
  }

  issue(n: number) {
    const d = issues.getIssue(this.sql, n);
    return d === undefined ? null : { ...d, version: this.version() };
  }
  issues(q: issues.IssueQuery) {
    return { ...issues.listIssues(this.sql, q), version: this.version() };
  }
  /** GET /issues: database issues and the numbered issue files beside them (conversations/read.ts listNumbered). */
  issueList(q: issues.IssueQuery) {
    record.recordFirst(this.sql);
    return { ...convRead.listNumbered(this.sql, q), version: this.version() };
  }
  /** A page of issue `n`'s comments, or null when there's no issue `n`. */
  issueComments(
    n: number,
    since: number | undefined,
    page: number,
    perPage: number,
  ) {
    if (issues.issueRow(this.sql, n) === undefined) return null;
    return {
      ...issues.issueComments(this.sql, n, since, page, perPage),
      version: this.version(),
    };
  }
  /** A page of every issue's comments. */
  allIssueComments(since: number | undefined, page: number, perPage: number) {
    return {
      ...issues.issueComments(this.sql, null, since, page, perPage),
      version: this.version(),
    };
  }
  commentById(id: number) {
    return issues.commentById(this.sql, id);
  }
  reactionsOf(
    subject: "issue" | "comment",
    id: number,
    content: string | undefined,
    page: number,
    perPage: number,
  ) {
    return issues.reactions(this.sql, subject, id, content, page, perPage);
  }
  labels(page: number, perPage: number, q = "") {
    return issues.labels(this.sql, page, perPage, q);
  }
  label(name: string) {
    return issues.label(this.sql, name);
  }
  milestones(
    state: string,
    sort: string,
    direction: string,
    page: number,
    perPage: number,
    q = "",
  ) {
    return issues.milestones(
      this.sql,
      state,
      sort,
      direction,
      page,
      perPage,
      q,
    );
  }
  milestone(n: number) {
    return issues.milestone(this.sql, n);
  }
  /** `full`: this repository's owner/name, so cross-references from here come with their source as it is now. */
  /**
   * Issue or pull request `n`'s timeline (issues/store.ts timelineKeys), read in ranges of
   * entries ([offset, limit] each), with each kind's rows read by id and the total. A page of
   * GET …/issues/:n/timeline is one range; the conversation's page reads its head, the slice it
   * was asked for and its tail in this one call. Null when there's no such issue. A fixed number
   * of queries per range, whatever the conversation's length.
   */
  issueTimeline(
    n: number,
    ranges: readonly (readonly [offset: number, limit: number])[],
    full: string | null = null,
  ) {
    if (issues.issueRow(this.sql, n) === undefined) return null;
    const keyed = ranges
      .slice(0, 4)
      .map(([o, l]) => issues.timelineKeys(this.sql, n, o, Math.min(l, 100)));
    const all = keyed.flat();
    const of = (k: issues.TimelineKind) =>
      all.filter((x) => x.kind === k).map((x) => x.id);
    const comments = new Map(
      issues.commentsById(this.sql, of("commented")).map((c) => [c.id, c]),
    );
    const events = issues.eventsById(this.sql, of("event"));
    const byEvent = new Map(events.map((e) => [e.id, e]));
    const reviews = new Map(
      pulls.verdictsByIds(this.sql, n, of("reviewed")).map((v) => [v.id, v]),
    );
    type Entry =
      | { kind: "commented"; comment: issues.CommentData }
      | { kind: "reviewed"; review: pulls.VerdictRow }
      | { kind: "event"; event: issues.IssueEventRow };
    const entry = (k: issues.TimelineKey): Entry[] => {
      if (k.kind === "commented") {
        const c = comments.get(k.id);
        return c === undefined ? [] : [{ kind: "commented", comment: c }];
      }
      if (k.kind === "reviewed") {
        const v = reviews.get(k.id);
        return v === undefined ? [] : [{ kind: "reviewed", review: v }];
      }
      const e = byEvent.get(k.id);
      return e === undefined ? [] : [{ kind: "event", event: e }];
    };
    return {
      ranges: keyed.map((ks) => ks.flatMap(entry)),
      total: issues.timelineCount(this.sql, n),
      sources: full === null ? [] : issues.crossSources(this.sql, events, full),
      version: this.version(),
    };
  }
  /**
   * The conversation's window on issue or pull request `n`'s timeline, in one call: its first
   * `head` entries, `slice` from `from` (Load more; null: none) and its last `tail`, never
   * overlapping, with the total. The issue and pull request pages read it (…/issues/:n/page).
   */
  issueTimelineWindow(
    n: number,
    w: { head: number; slice: number; tail: number; from: number | null },
    full: string | null = null,
  ) {
    if (issues.issueRow(this.sql, n) === undefined) return null;
    const total = issues.timelineCount(this.sql, n);
    const headEnd = Math.min(w.head, total);
    const tailStart = Math.max(headEnd, total - w.tail);
    const from =
      w.from === null ? null : Math.min(Math.max(w.from, headEnd), tailStart);
    const sliceEnd =
      from === null ? headEnd : Math.min(from + w.slice, tailStart);
    const r = this.issueTimeline(
      n,
      [
        [0, headEnd],
        [from ?? headEnd, from === null ? 0 : sliceEnd - from],
        [tailStart, total - tailStart],
      ],
      full,
    );
    if (r === null) return null;
    return {
      ...r,
      total,
      /** Where each range starts: the head at 0, the slice, the tail. */
      at: { slice: from, sliceEnd, tail: tailStart, headEnd },
    };
  }
  issueEvents(
    n: number,
    page: number,
    perPage: number,
    full: string | null = null,
  ) {
    return issues.issueEvents(this.sql, n, page, perPage, full);
  }
  pull(n: number) {
    return pulls.getPull(this.sql, n);
  }
  pulls(q: pulls.PullQuery) {
    return {
      ...pulls.listPulls(this.sql, q, (rows) =>
        issues.issueData(
          this.sql,
          rows.flatMap((r) => issues.issueRow(this.sql, r.number) ?? []),
        ),
      ),
      version: this.version(),
    };
  }
  /**
   * GET …/commits/:sha/pulls in one call: `commit` is a full object id, or a branch name resolved
   * here to its tip (as GitHub accepts). Undefined: no such branch.
   */
  commitPulls(commit: string, p: { page: number; perPage: number }) {
    const hex = commit.toLowerCase();
    const sha = OID.test(hex)
      ? hex
      : this.stateFor([`refs/heads/${commit}`]).refs.find(
          (r) => r.name === `refs/heads/${commit}`,
        )?.oid;
    if (sha === undefined) return undefined;
    return {
      ...pulls.commitPulls(this.sql, sha, p, (rows) =>
        issues.issueData(
          this.sql,
          rows.map((r) => issues.issueRow(this.sql, r.number)!),
        ),
      ),
      version: this.version(),
    };
  }
  requestedReviewers(n: number) {
    return pulls.requestedReviewers(this.sql, n);
  }
  /**
   * GET pull's reads in one call: the pull, its base's tip, the packs the engine needs, its
   * requested reviewers and, when asked, a page of its reviews. With settlePull after the engine,
   * an open pull costs two Repo DO calls (audit: tests/api/audit.ts).
   */
  pullView(
    n: number,
    include: {
      reviews?: { page: number; perPage: number } | undefined;
      /** Each reviewer's latest review that isn't a comment (pulls/store.ts latestVerdicts). */
      latest?: boolean | undefined;
      reviewComments?: { page: number; perPage: number } | undefined;
      /** The pull's conversation comments (the issues store's, as GET …/issues/:n/comments). */
      comments?: { perPage: number } | undefined;
      /** The head commit's latest check runs and combined status, from CI's store on this sql (GET …/pulls/:n/view); `repo`: owner/name as CI's routes name it. */
      checks?:
        | {
            perPage: number;
            repo: string;
            /** Where the rollup's page of contexts starts (GraphQL's contexts cursor). */
            offset?: number | undefined;
          }
        | undefined;
      /** The base branch's required checks at the head: each context's wanted source and what satisfied it. */
      required?: boolean | undefined;
      /** Other work changing this pull request's files (overlap/store.ts; the page's "Also changing these files"). */
      overlaps?: boolean | undefined;
      /** This viewer's pending review and its comments (the page's draft), in the same call. */
      pendingFor?: string | undefined;
    } = {},
  ) {
    const d = pulls.getPull(this.sql, n);
    if (d === undefined) return null;
    const s = this.stateFor([d.pull.target]);
    const checks = include.checks;
    return {
      version: this.version(),
      pull: d,
      tip: s.refs.find((r) => r.name === d.pull.target)?.oid ?? null,
      packs: s.packs,
      requested: pulls.requestedReviewers(this.sql, n),
      ...(include.reviews !== undefined
        ? {
            reviews: pulls.verdicts(
              this.sql,
              n,
              include.reviews.page,
              include.reviews.perPage,
            ),
          }
        : {}),
      ...(include.latest === true
        ? { latest: pulls.latestVerdicts(this.sql, n) }
        : {}),
      // The pull request page's review comments (GET …/pulls/:n/page), in the same call.
      ...(include.reviewComments !== undefined
        ? {
            reviewComments: pulls.reviewComments(
              this.sql,
              n,
              null,
              include.reviewComments.page,
              include.reviewComments.perPage,
            ),
          }
        : {}),
      ...(include.comments !== undefined
        ? this.commentEnds(n, include.comments.perPage)
        : {}),
      ...(include.overlaps === true
        ? {
            overlaps:
              d.issue.state === "open" ? ov.pullOverlaps(this.sql, n) : [],
          }
        : {}),
      ...(checks !== undefined ? this.headChecks(checks, d.pull.head) : {}),
      ...(include.required === true
        ? { required: this.requiredAt(d.pull.target, d.pull.head) }
        : {}),
      ...(include.pendingFor !== undefined
        ? { pending: this.pendingReview(n, null, include.pendingFor) ?? null }
        : {}),
    };
  }
  /** pullView's checks: the head commit's latest check runs, its combined status and its rollup, from CI's store. */
  private headChecks(
    o: { perPage: number; repo: string; offset?: number | undefined },
    head: string,
  ) {
    const ci = new CiStore(this.ctx.storage, this.env, o.repo);
    return {
      checkRuns: ci.checksForRef(head, { latest: true }, o.perPage, 0),
      status: ci.combinedStatus(head, o.perPage, 0),
      // Over every check and status, whatever their number: the first 100 can't say the whole.
      rollup: ci.rollup(head, o.perPage, o.offset ?? 0),
    };
  }
  /** The base's required checks at `head`: each context, the source its rule wants (app_id), and what satisfied it. */
  private requiredAt(target: string, head: string): RequiredCheck[] {
    // No rule, or a rule without required checks.
    const rc = ruleFor(this.sql, target)?.rule.checks ?? null;
    return rc !== null && rc.contexts.length > 0
      ? requiredChecksState(this.sql, head, rc.contexts, runnerContexts(rc))
          .checks
      : [];
  }
  /**
   * pullView's comments: the first page and, past it, the last two pages (on their own, at least the last
   * `perPage` comments, for `comments(last: N)`), at most 3 pages read.
   */
  private commentEnds(n: number, perPage: number) {
    const comments = issues.issueComments(this.sql, n, undefined, 1, perPage);
    const k = Math.ceil(comments.total / perPage);
    if (k <= 1)
      return { comments, commentsLast: { offset: 0, items: comments.items } };
    const from = Math.max(1, k - 1);
    const items = [];
    for (let p = from; p <= k; p++)
      items.push(
        ...issues.issueComments(this.sql, n, undefined, p, perPage).items,
      );
    return { comments, commentsLast: { offset: (from - 1) * perPage, items } };
  }
  /**
   * After the engine: note what it found (noteCheck; may request code owners), evaluate the
   * base's protection rule for `who` (gate), and read the pull and its requested reviewers back.
   */
  async settlePull(
    n: number,
    check: Check | null,
    who: Who,
    methods: Methods | null,
  ) {
    if (check !== null) await this.noteCheck(n, check);
    const d = pulls.getPull(this.sql, n);
    return d !== undefined
      ? {
          pull: d,
          gate: this.gate(n, who, methods),
          requested: pulls.requestedReviewers(this.sql, n),
          version: this.version(),
        }
      : null;
  }
  /** A page of pull request `n`'s reviews, or null when there's no such pull request. */
  pullReviews(n: number, page: number, perPage: number, viewer = "") {
    if (pulls.pullRow(this.sql, n) === undefined) return null;
    return {
      ...pulls.verdicts(this.sql, n, page, perPage),
      // The viewer's own pending review (never anyone else's).
      pending: this.pendingReview(n, null, viewer)?.review,
      version: this.version(),
    };
  }
  pullReview(n: number, id: number) {
    return pulls.verdictById(this.sql, n, id);
  }
  /**
   * `login`'s pending review on pull request `n` (by id, or theirs if `id` is null) with its
   * comments, as review rows read: anyone but its author gets undefined, as if there were none.
   */
  pendingReview(n: number, id: number | null, login: string) {
    const p =
      id === null
        ? pending.pendingOf(this.sql, n, login)
        : pending.pendingFor(this.sql, n, id, login);
    if (p === undefined) return undefined;
    const revision = pulls.pullRow(this.sql, n)?.revision ?? 0;
    return {
      review: pending.pendingAsVerdict(p, revision),
      comments: pending
        .pendingComments(this.sql, p.id)
        .map((c) => ({ ...c, reactions: issues.noReactions() })),
    };
  }
  /** A pending review's comment, for its author only. */
  pendingComment(id: number, login: string) {
    const c = pending.pendingCommentFor(this.sql, id, login);
    return c === undefined
      ? undefined
      : { ...c, reactions: issues.noReactions() };
  }
  /**
   * What the collab queue needs to auto-merge pull request `n` (pulls/consumer.ts), or null when
   * there's nothing to do (merged, closed, auto-merge off).
   */
  autoMergeJob(n: number): {
    pull: {
      id: number;
      head: string;
      target: string;
      author: string;
      authorId: number | null;
      title: string;
    };
    auto: automerge.AutoMerge;
    key: string;
  } | null {
    const am = automerge.autoMergeOf(this.sql, n);
    const p = pulls.pullRow(this.sql, n);
    const key = this.meta("key");
    if (
      am === undefined ||
      p === undefined ||
      key === undefined ||
      p.state === "merged" ||
      p.state === "closed"
    )
      return null;
    return {
      pull: {
        id: p.id,
        head: p.head,
        target: p.target,
        author: p.author,
        authorId: p.authorId ?? null,
        title: p.title,
      },
      auto: am,
      key,
    };
  }

  /** The queued auto-merge for (head:tip) `token` didn't happen: let the next trigger queue it again. */
  autoMergeMissed(n: number, token: string): void {
    this.sql.exec(
      "UPDATE reviews SET auto_merge_due = NULL WHERE id = ? AND auto_merge_due = ?",
      n,
      token,
    );
  }

  /**
   * Auto-merge refused by a push hook (pulls/consumer.ts): said on the pull request's timeline with
   * the hook's lines (`auto_merge_refused`, githost's own event), once per head and reason: a busy
   * base retries it on every move, and the same refusal isn't said again. It stays on and is tried
   * again on the next head push, base move or rule change, as a blocked one is; never on a timer.
   */
  async autoMergeRefused(
    a: Actor,
    n: number,
    head: string,
    token: string,
    reason: string,
  ): Promise<void> {
    await this.tx((db, now) => {
      this.autoMergeMissed(n, token);
      const last = this.sql
        .exec<{ data: string }>(
          "SELECT data FROM issue_events WHERE issue = ? AND event = 'auto_merge_refused' ORDER BY id DESC LIMIT 1",
          n,
        )
        .toArray()[0];
      const was =
        last === undefined
          ? undefined
          : (JSON.parse(last.data) as { reason?: string; head?: string });
      if (was?.reason !== reason || was.head !== head)
        issues.timeline(db, a, n, "auto_merge_refused", { reason, head }, now);
      return {};
    });
  }

  // ---- the merge queue (pulls/queue.ts; its steps run in pulls/consumer.ts) ----

  /** Arm the shared alarm for the queues' next deadline (check timeouts, min-entries waits), if sooner. */
  private async armQueueAlarm(): Promise<void> {
    const next = queue.nextDeadline(this.sql);
    if (next === null) return;
    await this.alarmBy(Math.max(next, Date.now()));
  }

  /** The alarm: each queue's timeouts and waits (local writes only), then the next deadline. */
  private async queueAlarm(): Promise<void> {
    const now = Date.now();
    const bases = queue.queuedBases(this.sql);
    if (bases.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      for (const base of bases) queue.tick(this.db, base, now);
    });
    await this.flush();
    await this.armQueueAlarm();
  }

  /** Add pull request `n` to its base's merge queue as `a` (the route authorized pulls:merge). */
  async queueEnqueue(
    a: Actor,
    n: number,
    o: queue.EnqueueOpts,
  ): Promise<Result<queue.Entry & { position: number }>> {
    const out = await this.tx((db, now) => queue.enqueue(db, a, n, o, now));
    await this.armQueueAlarm();
    return out;
  }

  /** Take pull request `n` out of its merge queue (dequeuePullRequest); false if it wasn't in one. */
  async queueDequeue(a: Actor, n: number): Promise<Result<boolean>> {
    return this.tx((db, now) =>
      queue.dequeue(db, a, n, "MANUAL", now, `removed by ${a.name}`),
    );
  }

  /**
   * Step `enqueue` (pulls/automerge.ts on a queue base): enter the queue as the auto-merge's
   * enabler, if it is still on, by them, at `head`. Not ready any more: the next change queues
   * the step again (its due mark is cleared).
   */
  async queueStepEnqueue(
    a: Actor,
    n: number,
    head: string,
  ): Promise<Result<boolean>> {
    return this.tx((db, now) => {
      const am = automerge.autoMergeOf(this.sql, n);
      const p = pulls.pullRow(this.sql, n);
      if (
        am === undefined ||
        p === undefined ||
        p.head !== head ||
        am.by.toLowerCase() !== a.name.toLowerCase() ||
        p.state === "merged" ||
        p.state === "closed"
      )
        return false;
      if (queue.entryOf(this.sql, n) !== undefined) return true;
      const blockers = queue.enqueueBlockers(
        this.sql,
        n,
        { name: am.by, admin: am.admin, teams: am.teams ?? [] },
        p.target,
      );
      if (
        blockers === undefined ||
        blockers.length > 0 ||
        queue.queueOf(this.sql, p.target) === undefined
      ) {
        this.sql.exec(
          "UPDATE reviews SET auto_merge_due = NULL WHERE id = ?",
          n,
        );
        return false;
      }
      // As the enabler: their id, or none (the site admin's), never the caller's.
      const by: Actor = {
        repo: a.repo,
        name: am.by,
        kind: am.byKind,
        ...am.for,
      };
      if (am.id !== null) by.id = am.id;
      queue.enqueue(
        db,
        by,
        n,
        { admin: am.admin, id: am.id, teams: am.teams ?? [] },
        now,
      );
      return true;
    });
  }

  /** `collab.mergeable` `page` (pulls/mergeable.ts): queue the next page of a base's checks. */
  /**
   * `collab.mergeable` `auto` and `head`: the next page of pull requests to reconsider for
   * auto-merge, or to refresh after their head's checks changed, and a step for the rest.
   */
  async mergeableContinue(
    step: Extract<mergeable.MergeableStep, { op: "auto" | "head" }>,
    actor: EventActor,
  ): Promise<void> {
    await this.tx((db, now) => {
      if (step.op === "auto")
        automerge.autoMergeDueWhere(db.sql, step.where, now, actor, step.after);
      else pulls.headChecksChanged(db.sql, step.sha, step.after);
    });
  }

  async mergeablePage(
    a: Pick<Actor, "name" | "kind" | "id">,
    step: Extract<mergeable.MergeableStep, { op: "page" }>,
  ): Promise<number> {
    const r = await this.tx((db, now) =>
      mergeable.mergeablePage(db.sql, a, step, now),
    );
    return "ok" in r ? r.ok : 0;
  }

  /**
   * `collab.mergeable` `pull`: what the engine needs to check pull request `n` against its base's
   * tip now, or undefined when there's nothing to check: it's gone, merged or closed, its base is
   * gone, or a check for this (head, tip) is already noted (the head check may have run first).
   */
  mergeableJob(
    n: number,
  ): { key: string; packs: string[]; head: string; tip: string } | undefined {
    const r = this.review(n);
    const key = this.meta("key");
    if (
      r === undefined ||
      key === undefined ||
      r.state === "merged" ||
      r.state === "closed"
    )
      return undefined;
    const tip = this.cur(r.target);
    if (tip === ZERO_ID) return undefined;
    const c = checkOf(
      this.sql
        .exec<{ checked: string | null }>(
          "SELECT checked FROM reviews WHERE id = ?",
          n,
        )
        .one().checked,
    );
    if (
      c !== undefined &&
      c.head === r.head &&
      c.tip === tip &&
      c.mergeable !== "unknown"
    )
      return undefined;
    return {
      key,
      packs: this.packList().map((p) => p.key),
      head: r.head,
      tip,
    };
  }

  /** Step `tick`: failed and timed-out entries leave, a queue its rule dropped is cleared. */
  async queueTick(base: string): Promise<void> {
    await this.tx((db, now) => queue.tick(db, base, now));
    await this.armQueueAlarm();
  }

  /** Step `build`, first half: what the engine needs, or undefined when the step is stale. */
  queueBuildJob(
    n: number,
    gen: number,
  ):
    | (queue.BuildJob & {
        key: string;
        packs: string[];
        hooks: MergeHooks | null;
      })
    | undefined {
    const j = queue.buildJob(this.sql, n, gen);
    const key = this.meta("key");
    if (j === undefined || key === undefined) return undefined;
    return {
      ...j,
      key,
      hooks: this.mergeHooks(j.base),
      packs: this.sql
        .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
        .toArray()
        .map((p) => p.key),
    };
  }

  /**
   * Step `build`, second half: the engine's result. Its pack (if any) becomes visible in the
   * transaction that creates the group's ref; a stale step adds nothing.
   */
  async queueBuilt(
    n: number,
    gen: number,
    r: queue.BuildResult,
    pack: { key: string; objects: number; bytes: number } | null,
    pushHooks?: PushHooksWrite,
  ): Promise<Result<ReturnType<typeof queue.built>>> {
    const out = await this.tx((db, now) => {
      // Push hooks judged the group (pulls/consumer.ts): its runs, witnessed here. The base moves
      // only when the group lands, so no registration is written (a group that would change the
      // hooks is refused: the queue merges as no admin).
      if (pushHooks !== undefined)
        ph.writePushHooks(this.sql, pushHooks, () => false, now);
      const j = r.ok ? queue.buildJob(this.sql, n, gen) : undefined;
      const packed = pack !== null && pack.objects > 0 && j !== undefined;
      if (packed) {
        this.insertPack(
          pack.key,
          pack.objects,
          pack.bytes,
          1,
          j.enqueuer.name,
          undefined,
        );
        // Provenance: the group's commits were made for the enqueuer (and whoever they act
        // for), as a merge's are for the merger (pulls/merge.ts).
        if (r.ok)
          prov.recordCommits(this.sql, r.made, j.enqueuer, null, now, null);
      }
      return { built: queue.built(db, n, gen, r, now), packed };
    });
    if ("ok" in out && out.ok.packed) await this.scheduleRepack();
    await this.armQueueAlarm();
    return "ok" in out ? { ok: out.ok.built } : out;
  }

  /** Step `land`, first half: whose authorization to check, or undefined when the step is stale. */
  queueLandJob(
    n: number,
    gen: number,
  ): (queue.LandJob & { source: MergeSource | null }) | undefined {
    const j = queue.landJob(this.sql, n, gen);
    return j === undefined ? undefined : { ...j, source: this.mergeSource(n) };
  }

  /**
   * What a path check of pull request `n` reads its changed paths from (pulls/merge.ts
   * changedPaths): its head, its base's tip and the packs, and whether the base is the default
   * branch. Null when it has no row or no storage key.
   */
  mergeSource(n: number): MergeSource | null {
    const t = this.sql
      .exec<{ target: string; head: string }>(
        "SELECT target, head FROM reviews WHERE id = ?",
        n,
      )
      .toArray()[0];
    const key = this.meta("key");
    if (t === undefined || key === undefined) return null;
    const cur = this.cur(t.target);
    return {
      key,
      packs: this.sql
        .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
        .toArray()
        .map((p) => p.key),
      tip: cur === ZERO_ID ? null : cur,
      head: t.head,
      toDefault: t.target === this.headRef(),
    };
  }

  /** Step `land`, second half: fast-forward the base to the group (pulls/queue.ts land). */
  async queueLand(
    n: number,
    gen: number,
    mayMerge: boolean | string,
    teams: string[] = [],
  ): Promise<Result<ReturnType<typeof queue.land>>> {
    const e = queue.entryOf(this.sql, n);
    const intoDefault = e !== undefined && e.base === this.headRef();
    return this.tx((db, now) =>
      queue.land(
        db,
        n,
        gen,
        mayMerge,
        now,
        pulls.mergePull,
        intoDefault,
        teams,
      ),
    );
  }

  /** A base's merge queue (GET /queue/{branch}; undefined: the default branch's): its configuration and entries, in order. */
  mergeQueue(base: string | undefined): {
    base: string | undefined;
    config: ReturnType<typeof queue.queueOf>;
    entries: queue.ListedEntry[];
  } {
    const b = base ?? this.headRef();
    if (b === undefined)
      return { base: undefined, config: undefined, entries: [] };
    const config = queue.queueOf(this.sql, b);
    // Each entry with its pull request's title and author, and its group's required checks: rows
    // of this DO (at most MAX_ENTRIES), for the queue page.
    const entries = queue.entriesOf(this.sql, b).map((e, i) => {
      const p = pulls.pullRow(this.sql, e.pull);
      return {
        ...e,
        position: i + 1,
        pr:
          p !== undefined
            ? {
                title: p.title,
                author: p.author,
                authorKind: p.authorKind,
                authorId: p.authorId ?? null,
                owner: p.authorOwner ?? null,
                ownerType: p.authorOwnerType ?? null,
              }
            : null,
        checks:
          config !== undefined
            ? queue.groupChecks(this.sql, e, config.contexts, config.runner)
            : null,
      };
    });
    return { base: b, config, entries };
  }

  /** A page of pull request `n`'s threads with its head (for `outdated`), or null when there's no such pull request. */
  reviewThreads(n: number, page: number, perPage: number) {
    const p = pulls.pullRow(this.sql, n);
    return p !== undefined
      ? {
          ...threads.threads(this.sql, n, page, perPage),
          head: p.head,
          version: this.version(),
        }
      : null;
  }
  reviewThread(n: number, id: number) {
    return threads.thread(this.sql, n, id);
  }
  /** A page of pull request `n`'s review comments (review `review`'s, or all: null), or null when there's no pull request `n`. */
  reviewComments(
    n: number,
    review: number | null,
    page: number,
    perPage: number,
  ) {
    if (pulls.pullRow(this.sql, n) === undefined) return null;
    return {
      ...pulls.reviewComments(this.sql, n, review, page, perPage),
      version: this.version(),
    };
  }
  /** A page of every pull request's review comments. */
  allReviewComments(page: number, perPage: number) {
    return {
      ...pulls.reviewComments(this.sql, null, null, page, perPage),
      version: this.version(),
    };
  }
  lineCommentsById(n: number, ids: number[]) {
    return pulls.lineCommentsById(this.sql, n, ids);
  }

  /**
   * Retiring an agent (V2-3; accounts/retire.ts): its open work on item `n` goes to `to`, its
   * creator, as far as `to` reaches here. `to`'s role is resolved as a request's would be (its own
   * rows and its chain's, the owner's facts from this DO's cache, its grant): an assignment needs
   * read, a review request write. Where it falls short, `from` is still removed and nobody added.
   */
  async handBack(
    a: Actor,
    n: number,
    from: { login: string; kind: Kind },
    to: Subject,
  ): Promise<Result<pulls.HandedBack>> {
    const chain = to.chain.map((c) => c.login);
    const part = this.policy(to.login, undefined, undefined, chain);
    const { subject, policy } = await subjectHere(
      (o, l) => this.ownerFacts(o, l, false, chain),
      (ids) => teamGrants(this.sql, ids),
      part,
      { subject: to, job: null, meter: null },
    );
    const read =
      decide(subject, policy, "issues:read").ok ||
      decide(subject, policy, "pulls:read").ok;
    const role = policy !== null ? roleOf(subject, policy) : null;
    const write =
      read &&
      decide(subject, policy, "pulls:write").ok &&
      role !== null &&
      rank(role) >= rank("write");
    const who = {
      login: to.login,
      kind: (to.type === "Bot" ? "agent" : "user") as Kind,
    };
    return this.tx((db, now) =>
      pulls.handBack(db, a, n, from, who, now, { read, write }),
    );
  }

  /** Every issue and pull request change: one transaction, its events in it. */
  async collab(a: Actor, op: CollabOp): Promise<Result<unknown>> {
    return this.tx((db, now) => collabOp(db, a, op, now));
  }

  // ---- decisions and delegation (platform: repo/decisions.ts) ----

  private get ddb(): dec.DecisionDb {
    return {
      sql: this.sql,
      emit: (a, type, data, at) => this.emit(a, type, data, at),
      timeline: (a, n, event, data, now) =>
        issues.timeline(this.db, a, n, event, data, now),
    };
  }

  /**
   * A principal by login, id pinned: the asker of `d`, a collaborator with a kept id (no call), or
   * the account itself (one Account DO call: the only call a decision act makes from here).
   */
  private async principal(
    login: string,
    d: dec.DecisionRecord | null,
    calls: { n: number },
  ): Promise<PrincipalRef> {
    // An asker not yet known by id has a null id.
    if (
      d !== null &&
      (login === "@asker" ||
        login.toLowerCase() === d.asked_by.login.toLowerCase()) &&
      d.asked_by.id !== null
    )
      return d.asked_by;
    // An asker not yet known by id (a request made for the author, a grant from before ids): look them up.
    if (login === "@asker") {
      if (d === null)
        throw new StoreError(422, "no asker here; name who decides");
      login = d.asked_by.login;
    }
    const c = collaboratorId(this.sql, login);
    if (c !== null && c.id !== null)
      return {
        id: c.id,
        login: c.login,
        type: c.type === "Bot" ? "Bot" : "User",
      };
    if (calls.n >= 1)
      throw new StoreError(500, "decisions: one account lookup per act");
    calls.n++;
    const a = await accountStubByLogin(this.env, login).profile();
    if (a === null || a.type === "Organization")
      throw new StoreError(422, `${login} is not a user or agent`);
    if (a.revokedAt !== null)
      throw new StoreError(422, `${a.login} is revoked`);
    const m = readMeta(this.sql);
    // A private personal repository: only its owner and collaborators can read it (org repositories: membership decides, checked when they act).
    if (
      m !== undefined &&
      m.visibility === "private" &&
      m.ownerType !== "Organization" &&
      c === null &&
      a.login.toLowerCase() !== m.owner.toLowerCase()
    )
      throw new StoreError(422, `${a.login} has no access to this repository`);
    return {
      id: a.id,
      login: a.login,
      type: a.type === "Bot" ? "Bot" : "User",
    };
  }

  private decisionJson(
    d: dec.DecisionRecord,
    who: Decider | null,
  ): dec.DecisionJson {
    const base = dec.withDelegators(d);
    if (who === null) return base;
    return {
      ...base,
      viewer: dec.viewerOf(this.sql, d, who, dec.writerSuggestions(this.sql)),
    };
  }

  /** List decisions (≤100 a page), with what the caller may do on each. */
  decisionsList(
    who: Decider,
    f: Omit<dec.ListFilter, "holder"> & { forLogin: string | undefined },
  ) {
    const holder =
      f.forLogin === undefined
        ? undefined
        : f.forLogin.toLowerCase() === who.login.toLowerCase()
          ? { id: who.id, login: who.login }
          : {
              id: collaboratorId(this.sql, f.forLogin)?.id ?? -1,
              login: f.forLogin,
            };
    const out = dec.listDecisions(this.sql, { ...f, holder });
    return {
      items: out.items.map((d) => this.decisionJson(d, who)),
      total: out.total,
      version: out.version,
    };
  }

  decisionGet(id: number, who: Decider) {
    const d = dec.getDecision(this.sql, id);
    return d !== undefined ? this.decisionJson(d, who) : null;
  }

  /** Ask a decision of someone (kinds ask and merge; reviews and runs are asked by their own flows). */
  async decisionAsk(
    a: Actor,
    who: Decider,
    q: {
      kind: DecisionKind;
      subject: number;
      asked_of: string;
      question: string | null;
    },
  ): Promise<Result<{ decision: dec.DecisionJson; calls: number }>> {
    const calls = { n: 0 };
    const issue = issues.issueRow(this.sql, q.subject);
    if (issue === undefined)
      return { error: "issue or pull request not found", status: 404 };
    const pull =
      issue.pull === 1 ? pulls.pullRow(this.sql, q.subject) : undefined;
    if (
      q.kind === "merge" &&
      (pull === undefined ||
        pull.state === "merged" ||
        issue.state === "closed")
    )
      return {
        error: "merge: the subject must be an open pull request",
        status: 422,
      };
    let of: PrincipalRef;
    try {
      of = await this.principal(q.asked_of, null, calls);
    } catch (e) {
      if (e instanceof StoreError)
        return { error: e.message, status: e.status };
      throw e;
    }
    const out = await this.tx((db, now) => {
      const r = dec.askDecision(
        this.ddb,
        a,
        {
          kind: q.kind,
          subject: q.subject,
          ref: pull?.target ?? null,
          title: issue.title,
          question: q.question,
          asked_by: {
            id: who.id,
            login: who.login,
            type: who.type === "Bot" ? "Bot" : "User",
          },
          asked_of: of,
          author:
            q.kind === "merge" && pull !== undefined
              ? {
                  login: pull.author,
                  id: null,
                  owner: null,
                  kind: pull.authorKind,
                }
              : null,
        },
        now,
      );
      return this.decisionJson(r.decision, who);
    });
    if ("error" in out) return out;
    return { ok: { decision: out.ok, calls: calls.n } };
  }

  /** Approve, send feedback, delegate or take back (canDecide first); the kind's own effect in the same transaction. */
  async decisionAct(
    a: Actor,
    who: Decider,
    input: {
      id: number;
      action: DecisionAct;
      to?: string | null | undefined;
      note?: string | null | undefined;
    },
  ): Promise<Result<{ decision: dec.DecisionJson; calls: number }>> {
    const calls = { n: 0 };
    const d = dec.getDecision(this.sql, input.id);
    if (d === undefined) return { error: "decision not found", status: 404 };
    // Approving a run sends it to the runner, which this route's 4 calls don't cover: the run's
    // own endpoint does it (and settles this decision, under the same author rule).
    if (
      d.kind === "run_approval" &&
      input.action === "approve" &&
      d.state === "open"
    )
      return {
        error: `approve the run itself: POST /repos/{owner}/{repo}/actions/runs/${d.subject}/approve (this decision is settled by it)`,
        status: 409,
      };
    let to: PrincipalRef | null = null;
    try {
      if (input.action === "delegate") {
        // Absent, null or "": nobody named.
        const named = input.to ?? "";
        if (named === "")
          return {
            error: 'delegate: name who decides (to), or "@asker"',
            status: 422,
          };
        to = await this.principal(named, d, calls);
      }
    } catch (e) {
      if (e instanceof StoreError)
        return { error: e.message, status: e.status };
      throw e;
    }
    const out = await this.tx((db, now) => {
      const r = dec.actOn(
        this.ddb,
        a,
        who,
        { id: input.id, action: input.action, to, note: input.note ?? null },
        now,
      );
      this.decisionEffect(db, a, who, { ...r, action: input.action }, now);
      return this.decisionJson(r.decision, who);
    });
    if ("error" in out) return out;
    return { ok: { decision: out.ok, calls: calls.n } };
  }

  /** What deciding does to the thing decided, in the act's transaction. */
  private decisionEffect(
    db: pulls.PullDb,
    a: Actor,
    who: Decider,
    r: dec.ActOutcome & { action: DecisionAct },
    now: number,
  ): void {
    const input = (x: { action: DecisionAct }) => x.action;
    const d = r.decision;
    const kindOfP = (t?: string): Kind => (t === "Bot" ? "agent" : "user");
    if (d.kind === "merge" && d.state === "approved" && r.result.counts) {
      // Approving a merge: auto-merge as the decider, for the head approved. The gate still
      // applies, automerge re-checks the decider's write access when it merges
      // (pulls/consumer.ts), and queues it only while the decision holds for that head (canDecide).
      const head = pulls.pullRow(this.sql, d.subject)?.head ?? null;
      this.sql.exec("UPDATE decisions SET head = ? WHERE id = ?", head, d.id);
      automerge.enableAutoMerge(
        db,
        a,
        d.subject,
        {
          method: "merge",
          title: null,
          message: null,
          admin: false,
          // Bypass is for whoever merges by hand; a decision's merge goes through the rule.
          teams: [],
          id: who.id,
        },
        now,
      );
      const via = JSON.stringify(
        d.chain.map((h) => ({
          login: h.from.login,
          kind: kindOfP(h.from.type),
        })),
      );
      this.sql.exec(
        "UPDATE reviews SET auto_merge = json_set(auto_merge, '$.delegatedBy', json(?), '$.decision', ?, '$.approvedHead', ?) WHERE id = ?",
        via,
        d.id,
        head,
        d.subject,
      );
    }
    if (d.kind !== "review") return;
    if (
      (input(r) === "delegate" || input(r) === "take_back") &&
      r.from !== null
    )
      pulls.swapReviewer(
        db,
        a,
        d.subject,
        r.from.login,
        { login: d.holder.login, kind: kindOfP(d.holder.type) },
        now,
      );
    if (d.state === "approved" || d.state === "feedback") {
      // The review itself, attributed to the decider and marked with the chain. A "yes" that
      // doesn't count (no write) is a comment; feedback without write is a comment too.
      const write =
        who.role === "write" ||
        who.role === "maintain" ||
        who.role === "admin" ||
        who.siteAdmin === true;
      const event =
        d.state === "approved"
          ? r.result.counts
            ? "APPROVE"
            : "COMMENT"
          : write
            ? "REQUEST_CHANGES"
            : "COMMENT";
      pulls.submitReview(
        db,
        a,
        d.subject,
        {
          event,
          body: d.note ?? "",
          commitId: null,
          comments: [],
          via: { delegatedBy: d.chain.map((h) => h.from.login) },
        },
        now,
      );
    }
  }

  // ---- pull requests from forks (pulls/forks.ts) ----

  /** In a fork: what a pull request from `ref` needs (one call): its tip, packs, key and network. */
  pullSource(ref: string): {
    key: string | null;
    network: string | null;
    head: string | null;
    packs: string[];
  } {
    const head = this.cur(ref);
    return {
      key: this.meta("key") ?? null,
      network: this.meta("network") ?? null,
      head: head === ZERO_ID ? null : head,
      packs: this.packList().map((p) => p.key),
    };
  }

  /**
   * For the `repository deleted` event (collab's consumer acts on it, pulls/forks.ts): as a fork,
   * its open pull requests into other repositories (their head becomes "unknown repository");
   * as a base, the forks with pull requests into it (they stop following it). At most
   * FORK_LINKS_ON_DELETE of each.
   */
  private forkLinks(): { fork_links?: ForkLinks } {
    // One SELECT per side, one row past the cap to know whether there are more.
    const out = this.sql
      .exec<{ base: string; base_key: string; number: number }>(
        "SELECT base, base_key, number FROM outgoing_pulls ORDER BY base, number LIMIT ?",
        FORK_LINKS_ON_DELETE + 1,
      )
      .toArray();
    const forks = this.sql
      .exec<{ repo: string; key: string }>(
        "SELECT DISTINCT r.head_repo AS repo, r.head_key AS key FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_repo IS NOT NULL AND r.head_key IS NOT NULL AND r.head_gone IS NULL AND i.state = 'open' ORDER BY repo LIMIT ?",
        FORK_LINKS_ON_DELETE + 1,
      )
      .toArray();
    if (out.length === 0 && forks.length === 0) return {};
    return {
      fork_links: {
        outgoing_pulls: out.slice(0, FORK_LINKS_ON_DELETE),
        incoming_forks: forks.slice(0, FORK_LINKS_ON_DELETE),
        truncated:
          out.length > FORK_LINKS_ON_DELETE ||
          forks.length > FORK_LINKS_ON_DELETE,
      },
    };
  }

  /** Its storage key (r<id>), or undefined if no repository is here (deleted, or never made). */
  storageKeyHere(): string | undefined {
    return readMeta(this.sql) === undefined ? undefined : this.meta("key");
  }

  /** In a fork: the base with storage key `baseKey` is gone; its pull requests stop following. */
  unlinkBase(baseKey: string): void {
    this.sql.exec("DELETE FROM outgoing_pulls WHERE base_key = ?", baseKey);
  }

  /** In the base: pull request `n`'s fork (`headKey`) was found gone when read (no deleter known). */
  /** Mark pull request `n`'s fork gone (if `headKey` is still its head's), and return the pull as it now is. */
  async forkHeadGone(n: number, headKey: string) {
    await this.tx((db, now) => pulls.forkGone(db, SYSTEM, n, headKey, now));
    return pulls.getPull(this.sql, n);
  }

  /** In a fork: `ref` has pull request `number` in `base`; a push to it re-syncs that. */
  linkPull(ref: string, base: string, baseKey: string, number: number): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO outgoing_pulls (ref, base, base_key, number) VALUES (?, ?, ?, ?)",
      ref,
      base,
      baseKey,
      number,
    );
  }

  /**
   * In the base: open a pull request from a fork of the same network. The adopted pack is
   * recorded first and kept even if the open is refused (forks/adopt.ts).
   */
  async openForkPull(
    a: Actor,
    pull: pulls.Open,
    network: string | null,
    pack: NewPack | undefined,
    link: { fork: string; base: string; baseKey: string },
  ): Promise<Result<{ n: number; pull: pulls.PullData }>> {
    if (pack !== undefined)
      await this.addPack(
        pack.key,
        pack.objects,
        pack.bytes,
        pack.duplicates,
        pack.agent,
        pack.known,
        pack.commits,
      );
    if (network === null || network !== this.meta("network"))
      return {
        error: "the head repository is not in this repository's fork network",
        status: 422,
      };
    // A fork's pull request follows a branch there (its outgoing link names it).
    const headRef = pull.headRef;
    if (headRef === null)
      return {
        error: "a fork's pull request needs its head branch",
        status: 422,
      };
    const r = await this.tx((db, now) => pulls.openPull(db, a, pull, now));
    if ("error" in r) return r;
    // The fork's outgoing link, from here: this call's subrequest, not the Worker's, so POST
    // /pulls from a fork stays within its fixed count (tests/api/audit.ts).
    await repoStub(this.env, link.fork).linkPull(
      headRef,
      link.base,
      link.baseKey,
      r.ok,
    );
    const opened = pulls.getPull(this.sql, r.ok);
    if (opened === undefined)
      return { error: "pull request not found", status: 404 };
    return { ok: { n: r.ok, pull: opened } };
  }

  /** In the base: a fork pull request as its re-sync needs it. */
  forkPullInfo(n: number): {
    open: boolean;
    headRepo: string | null;
    head: string;
    author: string;
    key: string;
    packs: string[];
    have: string[];
  } | null {
    const r = pulls.pullRow(this.sql, n);
    if (r === undefined) return null;
    const open =
      r.state !== "merged" &&
      this.sql
        .exec<{ state: string }>("SELECT state FROM issues WHERE number = ?", n)
        .one().state === "open";
    const have = this.sql
      .exec<{ oid: string }>(
        `SELECT DISTINCT oid FROM ${LIVE_REFS} WHERE name NOT LIKE 'refs/reviews/%' LIMIT 1000`,
      )
      .toArray()
      .map((x) => x.oid);
    return {
      open,
      headRepo: r.headRepo,
      head: r.head,
      author: r.author,
      key: this.meta("key") ?? "",
      packs: this.packList().map((p) => p.key),
      have: [...have, r.head],
    };
  }

  /** In the base: the fork's branch moved to `head` (adopted as `pack`): a new revision. */
  async syncForkPull(
    a: Actor,
    n: number,
    headRepo: string,
    head: string,
    pack: NewPack | undefined,
  ): Promise<Result<boolean>> {
    if (pack !== undefined)
      await this.addPack(
        pack.key,
        pack.objects,
        pack.bytes,
        pack.duplicates,
        pack.agent,
        pack.known,
        pack.commits,
      );
    return this.tx((db, now) => pulls.syncFork(db, a, n, headRepo, head, now));
  }

  // ---- releases (code-releases; tables and queries in releases/store.ts) ----

  /**
   * Kept tips under `prefix` (refs/archive/…, ARCHIVE_PREFIX), newest name first, before `before`
   * (a name, for the next page), at most `limit`: one range of the refs primary key, however many
   * tips are kept.
   */
  archivedPage(
    prefix: string,
    before: string | null,
    limit: number,
  ): KeptRow[] {
    if (!prefix.startsWith(ARCHIVE_PREFIX)) return [];
    const end = prefix + "\u{10FFFF}";
    return this.sql
      .exec<RefRow>(
        "SELECT name, oid, peeled FROM refs WHERE name >= ? AND name < ? ORDER BY name DESC LIMIT ?",
        prefix,
        before !== null && before < end ? before : end,
        limit,
      )
      .toArray()
      .map((r) => ({ ...r, by: this.archivedBy(r) }));
  }

  /**
   * Who replaced a kept tip: the ref_log row of the update that archived it, the same transaction's,
   * so the same ref, `old` the kept id and `at` within the name's second. One read of ref_log_old.
   */
  private archivedBy(r: RefRow): KeptBy | null {
    const k = keptOf(r.name);
    if (k === null) return null;
    return (
      this.sql
        .exec<KeptBy>(
          "SELECT agent, kind, agent_id AS agentId, owner, CASE WHEN new = ?5 THEN 'deletion' WHEN reason = 'restore' THEN 'restore' ELSE 'force_push' END AS reason FROM ref_log WHERE old = ?1 AND ref = ?2 AND at >= ?3 AND at < ?4 ORDER BY seq LIMIT 1",
          r.oid,
          k.ref,
          k.at,
          k.at + 1000,
          ZERO_ID,
        )
        .toArray()[0] ?? null
    );
  }

  /**
   * The kept tip an update of `ref` from `oid` at `at` left, if it's still kept: its name is
   * refs/archive/<ref>/<stamp of at>[-n], so one range of the refs key ('-' and '/' sort before '0').
   */
  private keptName(ref: string, oid: string, at: number): string | null {
    if (!keepsTips(ref)) return null;
    const base =
      ARCHIVE_PREFIX + ref.slice("refs/".length) + "/" + archiveStamp(at);
    return (
      this.sql
        .exec<{ name: string }>(
          "SELECT name FROM refs WHERE name >= ? AND name < ? AND oid = ? ORDER BY name LIMIT 1",
          base,
          base + "0",
          oid,
        )
        .toArray()[0]?.name ?? null
    );
  }

  /**
   * Deleted refs that still have a kept tip, newest deletion first: one per ref that doesn't
   * exist now, with the tip its deletion kept. Walks the log's deletions by ref_log_new, newest
   * first from `before` (a seq), reading at most DELETED_SCAN of them a page and stopping at the
   * window's start. `next` is where the following page starts, null when there's no more.
   */
  deletedPage(
    before: number | null,
    limit: number,
    now: number,
  ): { items: (KeptRow & { deletedSeq: number })[]; next: number | null } {
    const cutoff = now - RESTORE_WINDOW_DAYS * 86_400_000;
    const rows = this.sql
      .exec<{ seq: number; ref: string; old: string; at: number }>(
        "SELECT seq, ref, old, at FROM ref_log WHERE new = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
        ZERO_ID,
        before ?? Number.MAX_SAFE_INTEGER,
        DELETED_SCAN,
      )
      .toArray();
    const items: (KeptRow & { deletedSeq: number })[] = [];
    for (const r of rows) {
      if (r.at < cutoff) return { items, next: null };
      if (items.length === limit) return { items, next: r.seq + 1 };
      // Only a ref's latest update, and only while the ref is still gone: one listing per ref,
      // on whichever page holds its last deletion (one read of ref_log_ref, one of the refs key).
      const latest = this.sql
        .exec<{ seq: number }>(
          "SELECT seq FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
          r.ref,
        )
        .one().seq;
      if (latest !== r.seq || this.cur(r.ref) !== ZERO_ID) continue;
      const name = this.keptName(r.ref, r.old, r.at);
      if (name === null) continue;
      const row = { name, oid: r.old, peeled: null };
      items.push({ ...row, by: this.archivedBy(row), deletedSeq: r.seq });
    }
    return {
      items,
      next: rows.length === DELETED_SCAN ? (rows.at(-1)?.seq ?? null) : null,
    };
  }

  /**
   * The branch and tag lists' page (`prefix` is refs/heads/ or refs/tags/): `limit` refs by name
   * from `offset`, and how many there are. With `only`, the refs whose protection (`patterns`)
   * is `protected`: those are scanned in name order, at most REF_SCAN refs, and `truncated` says
   * the scan stopped there (the total then counts what it saw). Indexed reads otherwise.
   */
  refsUnder(o: {
    prefix: string;
    limit: number;
    offset: number;
    desc: boolean;
    only: { patterns: string[]; protected: boolean } | null;
  }): { refs: RefRow[]; total: number; truncated: boolean } {
    // The prefix as an index range: refs/heads/ ≤ name < refs/heads0 ("0" follows "/").
    const lo = o.prefix;
    const hi = `${o.prefix.slice(0, -1)}0`;
    const order = o.desc ? "DESC" : "ASC";
    if (o.only === null)
      return {
        refs: this.sql
          .exec<RefRow>(
            `SELECT name, oid, peeled FROM refs WHERE name >= ? AND name < ? ORDER BY name ${order} LIMIT ? OFFSET ?`,
            lo,
            hi,
            o.limit,
            o.offset,
          )
          .toArray(),
        total: this.sql
          .exec<{
            n: number;
          }>(
            "SELECT count(*) AS n FROM refs WHERE name >= ? AND name < ?",
            lo,
            hi,
          )
          .one().n,
        truncated: false,
      };
    const { patterns, protected: want } = o.only;
    const refs: RefRow[] = [];
    let total = 0;
    let seen = 0;
    for (const r of this.sql.exec<RefRow>(
      `SELECT name, oid, peeled FROM refs WHERE name >= ? AND name < ? ORDER BY name ${order} LIMIT ?`,
      lo,
      hi,
      REF_SCAN + 1,
    )) {
      if (++seen > REF_SCAN) break;
      if (matchesAny(r.name, patterns) !== want) continue;
      if (total >= o.offset && refs.length < o.limit) refs.push(r);
      total++;
    }
    return { refs, total, truncated: seen > REF_SCAN };
  }

  /**
   * The tips a web branch or tag list hands the engine, in one read: up to REF_SORT refs, all of
   * them, for it to sort by latest commit and page; past REF_SORT, the page's refs by name (tags
   * newest name first). With the true total, and the state the engine call needs (HEAD, its
   * ref, the packs: stateFor([null])), so the list is one Repo call.
   */
  listTips(o: {
    prefix: "refs/heads/" | "refs/tags/";
    page: number;
    perPage: number;
  }): {
    refs: RefRow[];
    total: number;
    order: "committed" | "name";
    state: ReturnType<Repo["stateFor"]>;
  } {
    const state = this.stateFor([null]);
    const desc = o.prefix === "refs/tags/";
    const all = this.refsUnder({
      prefix: o.prefix,
      limit: REF_SORT + 1,
      offset: 0,
      desc,
      only: null,
    });
    if (all.total <= REF_SORT)
      return { refs: all.refs, total: all.total, order: "committed", state };
    const one = this.refsUnder({
      prefix: o.prefix,
      limit: o.perPage,
      offset: (o.page - 1) * o.perPage,
      desc,
      only: null,
    });
    return { refs: one.refs, total: one.total, order: "name", state };
  }

  /**
   * The ref picker's list (GET /api/repos/:r/refs), by name: at most `limit` branches (the default
   * branch, then the first by name) and `limit` tags (the last by name), each kind's true total, and the
   * refs named in `include` (the ref a page shows) and those of the latest REF_LIST_RECENT ref
   * updates (what "recent pushes" checks) whether or not they made the cut. `q` keeps only refs
   * whose short name contains it (case-insensitive); the totals then count those. Each branch
   * whose tip is some pull request's head names it (`pull`).
   * Indexed reads: the same at 100,000 refs as at 10.
   */
  refList(o: { limit: number; q: string; include: string[] }): {
    refs: (RefRow & { pull?: number })[];
    branches: number;
    tags: number;
  } {
    const q = o.q.toLowerCase();
    const kind = (prefix: string, desc: boolean) => {
      // The prefix as an index range: refs/heads/ ≤ name < refs/heads0 ("0" follows "/").
      const range = "name >= ? AND name < ?";
      const lo = prefix;
      const hi = `${prefix.slice(0, -1)}0`;
      const match = q === "" ? "" : " AND instr(lower(substr(name, ?)), ?) > 0";
      const args = q === "" ? [] : [prefix.length + 1, q];
      const rows = this.sql
        .exec<RefRow>(
          `SELECT name, oid, peeled FROM refs WHERE ${range}${match} ORDER BY name ${desc ? "DESC" : "ASC"} LIMIT ?`,
          lo,
          hi,
          ...args,
          o.limit,
        )
        .toArray();
      const total = this.sql
        .exec<{ n: number }>(
          `SELECT count(*) AS n FROM refs WHERE ${range}${match}`,
          lo,
          hi,
          ...args,
        )
        .one().n;
      return { rows, total };
    };
    const heads = kind("refs/heads/", false);
    const tags = kind("refs/tags/", true);
    const out = new Map<string, RefRow>();
    const head = this.headRef();
    const def = head === undefined ? undefined : (this.ref(head) ?? undefined);
    if (def !== undefined && q === "") out.set(def.name, def);
    for (const r of heads.rows) out.set(r.name, r);
    for (const r of tags.rows) out.set(r.name, r);
    // The refs of the latest REF_LIST_RECENT updates: what a page's "recent pushes" checks.
    const recent = this.sql
      .exec<{ ref: string }>(
        "SELECT DISTINCT ref FROM (SELECT ref FROM ref_log ORDER BY seq DESC LIMIT ?)",
        REF_LIST_RECENT,
      )
      .toArray()
      .map((r) => r.ref);
    for (const n of [...o.include.slice(0, REF_LIST_INCLUDE), ...recent])
      for (const full of n.startsWith("refs/")
        ? [n]
        : [`refs/heads/${n}`, `refs/tags/${n}`]) {
        // Branches and tags only: kept tips and internal refs aren't the picker's.
        if (!full.startsWith("refs/heads/") && !full.startsWith("refs/tags/"))
          continue;
        const r = this.ref(full);
        if (r !== null) out.set(r.name, r);
      }
    // Pull requests at these branches' tips: one query over the tips listed.
    const tips = [...out.values()]
      .filter((r) => r.name.startsWith("refs/heads/"))
      .map((r) => r.oid);
    const pullAt = new Map(
      this.sql
        .exec<{ head: string; id: number }>(
          "SELECT head, max(id) AS id FROM reviews WHERE head IN (SELECT value FROM json_each(?)) GROUP BY head",
          JSON.stringify([...new Set(tips)]),
        )
        .toArray()
        .map((r) => [r.head, r.id]),
    );
    // By name, as git lists them (the picker puts the default first itself).
    return {
      refs: [...out.values()]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((r) => {
          const pull = r.name.startsWith("refs/heads/")
            ? pullAt.get(r.oid)
            : undefined;
          return pull === undefined ? r : { ...r, pull };
        }),
      branches: heads.total,
      tags: tags.total,
    };
  }

  /** Refs under `prefix`, by name (descending by default), one page (tags lists). */
  refsPage(
    prefix: string,
    limit: number,
    offset: number,
    desc = true,
  ): RefRow[] {
    return this.sql
      .exec<RefRow>(
        `SELECT name, oid, peeled FROM refs WHERE substr(name, 1, ?) = ? ORDER BY name ${desc ? "DESC" : "ASC"} LIMIT ? OFFSET ?`,
        prefix.length,
        prefix,
        limit,
        offset,
      )
      .toArray();
  }

  /** One ref, or null. */
  ref(name: string): RefRow | null {
    return (
      this.sql
        .exec<RefRow>("SELECT name, oid, peeled FROM refs WHERE name = ?", name)
        .toArray()[0] ?? null
    );
  }

  listReleases(drafts: boolean, limit: number, offset: number): Release[] {
    return this.rel.list(drafts, limit, offset);
  }

  getRelease(w: Which, drafts: boolean): Release | undefined {
    return this.rel.get(w, drafts);
  }

  /** A page of a release's assets and its tag (…/releases/{id}/assets), or undefined. */
  releaseAssets(
    id: number,
    drafts: boolean,
    limit: number,
    offset: number,
  ): { tag: string; assets: AssetRow[] } | undefined {
    const r = this.rel.get({ id }, drafts);
    return r === undefined
      ? undefined
      : { tag: r.tag, assets: this.rel.assetsPage(id, limit, offset) };
  }

  /**
   * Release-note autolinks in one call: which of these issue numbers exist (and are pull
   * requests), and, when commit ids need resolving, the packs the engine reads.
   */
  linkFacts(
    numbers: number[],
    withPacks: boolean,
  ): { issues: { number: number; pull: boolean }[]; packs: string[] } {
    return {
      issues: this.issueKinds(numbers),
      packs: withPacks ? this.packList().map((p) => p.key) : [],
    };
  }

  /** Which of these issue numbers exist here, and whether each is a pull request (autolinks). */
  issueKinds(numbers: number[]): { number: number; pull: boolean }[] {
    const n = [
      ...new Set(numbers.filter((x) => Number.isInteger(x) && x > 0)),
    ].slice(0, 2000);
    if (n.length === 0) return [];
    return this.ctx.storage.sql
      .exec<{ number: number; pull: number }>(
        `SELECT number, pull FROM issues WHERE number IN (${n.map(() => "?").join(", ")})`,
        ...n,
      )
      .toArray()
      .map((r) => ({ number: r.number, pull: r.pull === 1 }));
  }

  /** The published releases of these tags (the Tags page). */
  releasesForTags(tags: string[]) {
    return this.rel.forTags(tags);
  }

  /**
   * Create a release, or (`id`) change one. `tag`, when given, creates the release's tag in the
   * same transaction: compare-and-swap from ZERO_ID, logged and attributed like a push.
   */
  async saveRelease(
    a: Actor,
    id: number | undefined,
    r: NewRelease | ReleasePatch,
    tag: Update | undefined,
    base: ShapeBase,
  ): Promise<{
    error: "not found" | "tag taken" | "stale" | undefined;
    release: Release | undefined;
  }> {
    const out = this.ctx.storage.transactionSync(() => {
      const before = id === undefined ? undefined : this.rel.get({ id }, true);
      if (id !== undefined && before === undefined)
        return { error: "not found" as const, release: undefined };
      if (r.tag !== undefined && this.rel.tagTaken(r.tag, id))
        return { error: "tag taken" as const, release: undefined };
      if (tag !== undefined && this.cur(tag.ref) !== tag.old)
        return { error: "stale" as const, release: undefined };
      const now = Date.now();
      if (tag !== undefined) this.apply(a, tag, "release", now);
      let rid: number;
      if (id === undefined)
        rid = this.rel.insert(r as NewRelease, a.name, a.kind, now);
      else this.rel.update((rid = id), r, now);
      const rel = this.rel.get({ id: rid }, true);
      // Rolls the write back: what was just written can't be read.
      if (rel === undefined)
        throw new Error(`release ${rid} not found after its write`);
      this.releaseEvents(a, before, rel, base, now);
      return { error: undefined, release: rel };
    });
    await this.flush();
    return out;
  }

  /**
   * GitHub's `release` events for a change from `before` (undefined: created) to `after` (undefined:
   * deleted), in the caller's transaction: created, published, released / prereleased, edited
   * (with `changes`), unpublished, deleted. Publishing notifies the repository's watchers.
   */
  private releaseEvents(
    a: Actor,
    before: Release | undefined,
    after: Release | undefined,
    base: ShapeBase,
    at: number,
  ): void {
    const one = (
      action: string,
      r: Release,
      extra: Record<string, unknown> = {},
    ) =>
      this.emit(
        a,
        "release",
        { action, release: releaseJson(base, r), ...extra },
        at,
      );
    if (after === undefined) {
      if (before !== undefined) one("deleted", before);
      return;
    }
    // draft and prerelease are the rows' 0 or 1.
    const published =
      after.draft === 0 && (before === undefined || before.draft !== 0);
    const notify: NotifySpec = {
      subject: {
        type: "Release",
        // An unnamed release (no name, or an empty one) goes by its tag.
        title:
          after.name === null || after.name === "" ? after.tag : after.name,
        url: `/api/v3/repos/${base.full}/releases/${after.id}`,
      },
      participants: [],
    };
    if (before === undefined) one("created", after);
    else {
      const changes: Record<string, { from: unknown }> = {};
      if (before.name !== after.name) changes.name = { from: before.name };
      if (before.body !== after.body) changes.body = { from: before.body };
      if (before.tag !== after.tag) changes.tag_name = { from: before.tag };
      if (before.draft === 0 && after.draft !== 0) one("unpublished", after);
      if (
        Object.keys(changes).length > 0 ||
        (!published && before.prerelease !== after.prerelease)
      )
        one("edited", after, { changes });
    }
    if (published) one("published", after, { notify });
    if (
      published ||
      (before !== undefined &&
        after.draft === 0 &&
        before.prerelease !== 0 &&
        after.prerelease === 0)
    )
      one(after.prerelease !== 0 ? "prereleased" : "released", after);
  }

  /** Delete a release (not its tag); returns the ids of its assets, whose bytes go next. */
  async deleteRelease(
    a: Actor,
    id: number,
    base: ShapeBase,
  ): Promise<number[] | undefined> {
    const out = this.ctx.storage.transactionSync(() => {
      const r = this.rel.get({ id }, true);
      // Its unfinished uploads: aborted by the uploads' owner on its next turn.
      for (const u of this.sql
        .exec<{ id: number; upload_id: string }>(
          "SELECT id, upload_id FROM release_assets WHERE release = ? AND upload_id IS NOT NULL",
          id,
        )
        .toArray())
        this.abortSoon(assetKey(this.meta("key") ?? "", id, u.id), u.upload_id);
      const ids = this.rel.delete(id);
      if (r !== undefined)
        this.releaseEvents(a, r, undefined, base, Date.now());
      return ids;
    });
    await this.flush();
    await this.armUploads();
    return out;
  }

  /** An upload to abort on the uploads' owner's next turn (armUploads after the transaction). */
  private abortSoon(key: string, uploadId: string): void {
    uploads.ownUpload(this.sql, key, uploadId, 0);
  }

  /** Arm the uploads' pass for the earliest recorded deadline. */
  private async armUploads(): Promise<void> {
    const next = uploads.nextUploadDue(this.sql);
    if (next !== undefined)
      await retainBy(this.ctx.storage, "uploads", Math.max(next, Date.now()));
  }

  async reserveAsset(
    a: Actor,
    release: number,
    asset: {
      name: string;
      label: string | null;
      contentType: string;
      size: number;
      uploadId: string | null;
    },
  ) {
    const r = this.rel.get({ id: release }, true);
    if (r === undefined) return "no release" as const;
    // Plans: room for it in the owner's storage (M6), asked when it's first reserved (not again
    // when a multipart upload records its id); then reported, so the reservation counts at once.
    const m =
      plansOn(this.env) && asset.uploadId === null
        ? readMeta(this.sql)
        : undefined;
    if (m !== undefined) {
      const refused = await accountStubByLogin(this.env, m.owner).storageRoom(
        asset.size,
        "release asset",
      );
      if (refused !== null) return { refused };
    }
    // A starter of the same name is taken over: the upload it started is aborted, not left behind.
    const old = this.sql
      .exec<{ id: number; upload_id: string }>(
        "SELECT id, upload_id FROM release_assets WHERE release = ? AND name = ? AND state = 'starter' AND upload_id IS NOT NULL",
        release,
        asset.name,
      )
      .toArray()[0];
    const out = this.rel.reserveAsset(
      release,
      asset,
      a.name,
      a.kind,
      Date.now(),
    );
    if (typeof out === "string") return out;
    const key = this.meta("key") ?? "";
    if (old !== undefined && old.upload_id !== asset.uploadId)
      this.abortSoon(assetKey(key, release, old.id), old.upload_id);
    // The upload this records: owned until RELEASE_UPLOAD_MS, then aborted if never finished.
    if (asset.uploadId !== null)
      uploads.ownUpload(
        this.sql,
        assetKey(key, release, out.id),
        asset.uploadId,
        Date.now() + RELEASE_UPLOAD_MS,
      );
    await this.armUploads();
    if (m !== undefined) await this.reportStorage();
    return { asset: out, tag: r.tag, draft: r.draft !== 0 };
  }

  /** An upload finished (GitHub has no event for assets; the release's JSON lists them). */
  finishAsset(id: number, size: number) {
    const was = this.rel.asset(id)?.uploadId;
    if (was !== undefined && was !== null) uploads.forgetUpload(this.sql, was);
    return this.rel.finishAsset(id, size, Date.now());
  }

  asset(id: number) {
    return this.rel.asset(id);
  }

  patchAsset(id: number, name: string | undefined, label: string | undefined) {
    return this.rel.patchAsset(id, name, label, Date.now());
  }

  async deleteAsset(id: number) {
    const out = this.rel.deleteAsset(id);
    // The route aborts an unfinished upload with the deletion; nothing left to own.
    if (out?.uploadId !== undefined && out.uploadId !== null)
      uploads.forgetUpload(this.sql, out.uploadId);
    await this.reportStorage();
    return out;
  }

  downloadAsset(
    w: { id: number } | { tag: string; name: string },
    drafts: boolean,
  ) {
    return this.rel.download(w, drafts);
  }

  // ---- forks (code-releases; design: program repo, projects/code/notebooks/releases-forks.md) ----

  /**
   * A fork's starting point: refs (heads and tags), the live packs (shared, not copied) and the
   * network id (made on the first fork). Records the fork. The caller then registers the packs
   * with the network's ledger, before this repository's next garbage collection (15 min).
   */
  /**
   * The parent's side of a fork: its refs and packs to share, its network (made on first use),
   * the fork in its list, and GitHub's `fork` event (`forkee`: the new repository), at once.
   */
  async forkSnapshot(
    a: Actor,
    forkee: { full_name: string } & Record<string, unknown>,
    onlyDefault: boolean,
  ): Promise<{
    refs: RefRow[];
    head: string | null;
    packs: PackRow[];
    network: string;
  }> {
    const out = this.ctx.storage.transactionSync(() => {
      let network = this.meta("network");
      if (network === undefined)
        this.setMeta("network", (network = crypto.randomUUID()));
      const now = Date.now();
      this.sql.exec(
        "INSERT OR REPLACE INTO forks (name, by, at) VALUES (?, ?, ?)",
        forkee.full_name,
        a.name,
        now,
      );
      const s = this.state();
      const refs = s.refs.filter((r) =>
        onlyDefault
          ? r.name === s.head
          : r.name.startsWith("refs/heads/") || r.name.startsWith("refs/tags/"),
      );
      const full = {
        ...forkee,
        default_branch: (s.head ?? "refs/heads/main").replace(
          /^refs\/heads\//,
          "",
        ),
      };
      this.emit(
        { ...a, repo: this.meta("name") ?? a.repo },
        "fork",
        { forkee: full },
        now,
      );
      return { refs, head: s.head, packs: this.packList(), network };
    });
    await this.flush();
    return out;
  }

  /** Set up a new fork: refs logged as made by the forker (reason "fork"), the borrowed pack list. */
  async initFork(
    a: Actor,
    f: {
      parent: string;
      parentId: number;
      network: string;
      refs: RefRow[];
      packs: PackRow[];
    },
  ): Promise<boolean> {
    this.construct();
    const ok = this.ctx.storage.transactionSync(() => {
      if (
        this.packList().length > 0 ||
        this.state().refs.length > 0 ||
        this.meta("parent") !== undefined
      )
        return false;
      const now = Date.now();
      for (const p of f.packs)
        this.sql.exec(
          "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, ?, ?, ?, ?, ?)",
          p.key,
          p.objects,
          p.bytes,
          p.duplicates,
          a.name,
          now,
        );
      for (const r of f.refs) {
        this.sql.exec(
          "INSERT INTO refs VALUES (?, ?, ?)",
          r.name,
          r.oid,
          r.peeled,
        );
        this.sql.exec(
          "INSERT INTO ref_log (agent, ref, old, new, at, kind, reason) VALUES (?, ?, ?, ?, ?, ?, 'fork')",
          a.name,
          r.name,
          ZERO_ID,
          r.oid,
          now,
          a.kind,
        );
      }
      this.setMeta("parent", f.parent);
      this.setMeta("parent_id", String(f.parentId));
      this.setMeta("network", f.network);
      return true;
    });
    if (ok) {
      await this.flush();
      await this.scheduleRepack();
    }
    return ok;
  }

  /** Forks made from this repository, newest first. */
  listForks(
    limit: number,
    offset: number,
  ): { name: string; by: string; at: number }[] {
    return this.sql
      .exec<{ name: string; by: string; at: number }>(
        "SELECT name, by, at FROM forks ORDER BY at DESC, name LIMIT ? OFFSET ?",
        limit,
        offset,
      )
      .toArray();
  }

  /** This repository's parent and network, if it is a fork or has forks. */
  /** `parentId` tells the parent from a later repository given its name (null on older forks). */
  forkInfo(): {
    parent: string | null;
    parentId: number | null;
    network: string | null;
  } {
    const id = this.meta("parent_id");
    return {
      parent: this.meta("parent") ?? null,
      parentId: id === undefined ? null : Number(id),
      network: this.meta("network") ?? null,
    };
  }

  /**
   * A read-only connectivity check, for an administrator (GET /api/admin/repos/:r/check): the
   * engine walks every object every root (reclaimRoots) reaches over the listed packs, and names
   * each one no pack holds by id, with the root it hangs from (engine reclaim.rs `check`). A job:
   * a call without `id` starts one under a new id and answers `{id, running: true}` unless it ends
   * within seconds; a call with the id collects it. Writes nothing here. One engine call.
   */
  async checkObjects(id: string | undefined): Promise<CheckAnswer> {
    const repo = this.meta("key");
    if (repo === undefined) return { id: null, empty: true };
    const packs = this.packList();
    const check = id ?? `${Date.now()}-${crypto.randomUUID()}`;
    const res = await engineFetch(
      this.env,
      `${this.env.ENGINE_URL}/repos/${repo}/check`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [OBJECTS]: String(packs.reduce((a, p) => a + p.objects, 0)),
          [BYTES]: String(packs.reduce((a, p) => a + p.bytes, 0)),
        },
        body: JSON.stringify({
          packs: packs.map((p) => p.key),
          roots: this.reclaimRoots(),
          id: check,
        }),
      },
    );
    if (res.status === 202) return { id: check, running: true };
    if (!res.ok)
      throw new Error(`check: engine ${res.status}: ${await res.text()}`);
    return { id: check, ...(await res.json<Omit<CheckAnswer, "id">>()) };
  }

  /**
   * Reclaim's state, for an administrator (GET /api/admin/repos/:r/reclaim: the measurement of
   * what a repository stores against what it holds). Bounded: at most RECLAIM_STATE_LIST packs,
   * each with its last scan's row, and the totals over all of them. `why` says what reclaim does
   * next, or why it does nothing: the rule that picks a rewrite, "under threshold" with the
   * numbers, "nothing scanned", or the last step's error.
   */
  reclaimState(): {
    packs: {
      key: string;
      bytes: number;
      duplicates: number;
      live: number | null;
      unreachable: number | null;
    }[];
    packs_total: number;
    bytes_total: number;
    live_total: number | null;
    scanned_at: string | null;
    due: boolean;
    retry_at: string | null;
    job: boolean;
    cap: number;
    error: string | null;
    why: string;
  } {
    const packs = this.sql
      .exec<{
        key: string;
        bytes: number;
        duplicates: number;
        live: number | null;
        unreachable: number | null;
      }>(
        "SELECT p.key, p.bytes, p.duplicates, l.live, l.unreachable FROM packs p LEFT JOIN pack_live l ON l.key = p.key ORDER BY p.seq LIMIT ?",
        RECLAIM_STATE_LIST,
      )
      .toArray();
    const totals = this.sql
      .exec<{
        n: number;
        bytes: number | null;
        live: number | null;
        scanned: number;
      }>(
        "SELECT count(*) AS n, SUM(p.bytes) AS bytes, SUM(l.live) AS live, count(l.key) AS scanned FROM packs p LEFT JOIN pack_live l ON l.key = p.key",
      )
      .one();
    const time = (k: string) => {
      const v = Number(this.meta(k) ?? 0);
      return v > 0 ? new Date(v).toISOString() : null;
    };
    const cap = repackMax(this.env);
    const failed = this.meta("reclaim_error");
    const error = failed === undefined || failed === "" ? null : failed;
    const job = this.reclaimJob() !== undefined;
    const v = reclaimVerdict(this.packLive(), cap);
    const why = job
      ? "a rewrite is under way"
      : error !== null
        ? `the last step failed: ${error}`
        : v.key !== undefined
          ? `next rewrites ${v.key}: ${v.why}`
          : v.why;
    return {
      packs,
      packs_total: totals.n,
      bytes_total: totals.bytes ?? 0,
      live_total: totals.scanned > 0 ? (totals.live ?? 0) : null,
      scanned_at: time("reclaim_at"),
      due: this.meta("reclaim_due") === "1",
      retry_at: time("reclaim_retry"),
      job,
      cap,
      error,
      why,
    };
  }

  /**
   * For operators and tests: parent, network, the first NETWORK_LIST live packs (oldest first) and
   * packs awaiting collection, and how many of each there are.
   */
  networkInfo(): {
    key: string | null;
    parent: string | null;
    network: string | null;
    packs: string[];
    packs_total: number;
    garbage: string[];
    garbage_total: number;
  } {
    const keys = (q: string) =>
      this.sql
        .exec<{ key: string }>(q, NETWORK_LIST)
        .toArray()
        .map((r) => r.key);
    const count = (table: "packs" | "pack_garbage") =>
      this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one()
        .n;
    return {
      key: this.meta("key") ?? null,
      ...this.forkInfo(),
      packs: keys("SELECT key FROM packs ORDER BY seq LIMIT ?"),
      packs_total: count("packs"),
      garbage: keys("SELECT key FROM pack_garbage ORDER BY at LIMIT ?"),
      garbage_total: count("pack_garbage"),
    };
  }

  /**
   * Ledger: who holds each of `keys` (the first 2 × NETWORK_LIST asked for): at most
   * NETWORK_HOLDERS repositories a key, by name, and each key's count. One query.
   */
  packHolders(keys: string[]): {
    holders: Record<string, string[]>;
    counts: Record<string, number>;
  } {
    const asked = JSON.stringify(keys.slice(0, 2 * NETWORK_LIST));
    const holders: Record<string, string[]> = {};
    const counts: Record<string, number> = {};
    for (const k of keys.slice(0, 2 * NETWORK_LIST)) {
      holders[k] = [];
      counts[k] = 0;
    }
    const rows = this.sql
      .exec<{ key: string; repo: string; n: number }>(
        `SELECT key, repo, n FROM (
           SELECT key, repo,
             row_number() OVER (PARTITION BY key ORDER BY repo) AS i,
             count(*) OVER (PARTITION BY key) AS n
           FROM pack_holders WHERE key IN (SELECT value FROM json_each(?))
         ) WHERE i <= ? ORDER BY key, repo`,
        asked,
        NETWORK_HOLDERS,
      )
      .toArray();
    for (const r of rows) {
      (holders[r.key] ??= []).push(r.repo);
      counts[r.key] = r.n;
    }
    return { holders, counts };
  }

  // The network ledger: only on the DO named ledgerName(network). `pack_holders` says which
  // repositories list each shared pack; a pack is deleted from R2 when its last holder lets go.

  /** `holder` (a new fork) now lists `keys`, which `source` lists too. */
  borrowPacks(source: string, holder: string, keys: string[]): void {
    this.construct();
    this.ctx.storage.transactionSync(() => {
      for (const k of keys) {
        this.sql.exec(
          "INSERT OR IGNORE INTO pack_holders (key, repo) VALUES (?, ?)",
          k,
          source,
        );
        this.sql.exec(
          "INSERT OR IGNORE INTO pack_holders (key, repo) VALUES (?, ?)",
          k,
          holder,
        );
      }
    });
  }

  /** `holder` no longer lists `keys` (at most 1000): delete those nobody else holds, in one call. */
  async releasePacks(holder: string, keys: string[]): Promise<void> {
    const free = this.ctx.storage.transactionSync(() => {
      const out: string[] = [];
      for (const k of keys.slice(0, 1000)) {
        this.sql.exec(
          "DELETE FROM pack_holders WHERE key = ? AND repo = ?",
          k,
          holder,
        );
        if (
          this.sql
            .exec("SELECT 1 FROM pack_holders WHERE key = ? LIMIT 1", k)
            .toArray().length === 0
        )
          out.push(k);
      }
      return out;
    });
    await deletePacks(this.env, free);
  }

  // ---- webhooks (src/hooks/store.ts; the REST shapes are in src/hooks/api.ts) ----

  listHooks(): hooks.HookRow[] {
    return hooks.listHooks(this.sql);
  }

  getHook(id: number): hooks.HookRow | undefined {
    return hooks.getHook(this.sql, id);
  }

  createHook(
    repo: string,
    h: Parameters<typeof hooks.createHook>[1],
  ): hooks.HookRow | { error: string } {
    if (repoIdentity(this.sql) === undefined)
      setRepoIdentity(this.sql, {
        full_name: repo.includes("/") ? repo : `acceptance/${repo}`,
      });
    return hooks.createHook(this.sql, h);
  }

  updateHook(
    id: number,
    u: Parameters<typeof hooks.updateHook>[2],
  ): hooks.HookRow | undefined {
    return hooks.updateHook(this.sql, id, u);
  }

  deleteHook(id: number): boolean {
    return hooks.deleteHook(this.sql, id);
  }

  hookDeliveries(
    id: number,
    perPage: number,
    before: number | null,
  ): hooks.DeliveryRow[] {
    return hooks.deliveries(this.sql, id, perPage, before);
  }

  hookDelivery(id: number, delivery: number): hooks.DeliveryRow | undefined {
    const d = hooks.getDelivery(this.sql, id, delivery);
    return d === undefined
      ? undefined
      : {
          ...d,
          redeliverable:
            !hooks.isCut(d) ||
            (d.event_seq !== null &&
              storedEvent(this.sql, d.event_seq) !== undefined),
        };
  }

  /** For the `hooks` consumer: the hooks each event goes to, by seq. */
  hookTargets(evs: { seq: number; type: string }[]): Record<number, number[]> {
    const out: Record<number, number[]> = {};
    for (const e of evs.slice(0, 100))
      out[e.seq] = hooks.hooksFor(this.sql, e.type);
    return out;
  }

  /** For the delivery consumer: the request to send, or null if the hook is gone or inactive. */
  prepareDelivery(m: hooks.DeliveryMessage): PreparedDelivery | null {
    const h = hooks.getHook(this.sql, m.hook);
    if (h === undefined || (!h.active && m.event !== "ping")) return null;
    const repo = repoIdentity(this.sql);
    if (repo === undefined) return null;
    const origin = (this.env.PUBLIC_ORIGIN ?? "").replace(/\/+$/, "");
    let body: string;
    if (m.redeliver !== undefined) {
      const d = hooks.getDelivery(this.sql, m.hook, m.redeliver);
      if (d === undefined) return null;
      if (hooks.isCut(d)) {
        // Stored cut short: the original body is re-built from its event while the outbox has it.
        const ev =
          d.event_seq === null ? undefined : storedEvent(this.sql, d.event_seq);
        if (ev === undefined) return null;
        body = JSON.stringify(hooks.deliveryBody(ev, origin, this.sql));
      } else body = d.request.payload;
    } else if (m.event === "ping") {
      const [owner, name] = repo.full_name.includes("/")
        ? repo.full_name.split("/", 2)
        : ["acceptance", repo.full_name];
      if (owner === undefined || name === undefined)
        throw new Error(`repository name ${repo.full_name}`);
      body = JSON.stringify({
        zen: "Keep it logically awesome.",
        hook_id: h.id,
        hook: {
          type: "Repository",
          id: h.id,
          name: h.name,
          active: h.active,
          events: h.events,
          config: {
            ...h.config,
            // hooks/api.ts stores an empty secret as null.
            secret: h.config.secret !== null ? "********" : undefined,
          },
        },
        repository: hooks.repositoryObject(
          repo.id,
          owner,
          name,
          repo.visibility,
          origin,
          repo.owner_type,
        ),
      });
    } else {
      const ev = m.seq === null ? undefined : storedEvent(this.sql, m.seq);
      if (ev === undefined) return null;
      body = JSON.stringify(hooks.deliveryBody(ev, origin, this.sql));
    }
    return {
      url: h.config.url,
      contentType: h.config.content_type,
      secret: h.config.secret,
      body,
      hookId: h.id,
      repoId: repo.id,
    };
  }

  async recordDelivery(d: Omit<hooks.DeliveryRow, "id">): Promise<number> {
    const id = hooks.recordDelivery(this.sql, d);
    await retainBy(
      this.ctx.storage,
      "hook_deliveries",
      d.delivered_at + hooks.DELIVERY_KEEP_MS,
    );
    return id;
  }
}

export type CollabOp =
  | {
      op: "createIssue";
      title: string;
      body: string;
      /** None: empty. */
      labels: string[];
      assignees: issues.Who[];
      milestone: number | null;
    }
  | { op: "updateIssue"; n: number; patch: issues.IssuePatch }
  | { op: "labels"; n: number; names: string[]; mode: "add" | "set" | "remove" }
  | {
      op: "assignees";
      n: number;
      who: issues.Who[];
      mode: "add" | "set" | "remove";
    }
  | { op: "lock"; n: number; locked: boolean; reason: string | null }
  | {
      op: "comment";
      n: number;
      body: string;
      /** How each mentioned agent hears it, judged by the route (issues/reach.ts). */
      reach?: Choices | undefined;
    }
  | { op: "editComment"; id: number; body: string }
  | { op: "deleteComment"; id: number }
  | {
      op: "react";
      subject: "issue" | "comment";
      id: number;
      content: issues.Reaction;
    }
  | {
      op: "unreact";
      subject: "issue" | "comment";
      id: number;
      reaction: number;
      admin: boolean;
    }
  | {
      op: "saveLabel";
      old: string | null;
      name?: string;
      color?: string;
      description?: string | null;
    }
  | { op: "deleteLabel"; name: string }
  | {
      op: "saveMilestone";
      n: number | null;
      title?: string;
      description?: string | null;
      state?: "open" | "closed";
      dueOn?: number | null;
    }
  | { op: "deleteMilestone"; n: number }
  | { op: "openPull"; pull: pulls.Open }
  | {
      op: "updatePull";
      n: number;
      patch: issues.IssuePatch;
      base: string | null;
      /** Mark it a draft (true) or ready for review (false); absent, unchanged. */
      draft?: boolean | undefined;
    }
  | {
      op: "review";
      n: number;
      event: pulls.ReviewEvent;
      body: string;
      commitId: string | null;
      comments: pulls.LineComment[];
      teams?: string[];
      /** How each agent it mentions hears it (issues/reach.ts), judged for each text. */
      reach?: ReachAsk | undefined;
    }
  | { op: "editReview"; n: number; id: number; body: string }
  // Pending reviews (pulls/pending.ts): only their author ever reaches them.
  | {
      op: "startPending";
      n: number;
      body: string;
      commitId: string | null;
      comments: pulls.LineComment[];
    }
  | {
      op: "addPendingComment";
      n: number;
      id: number;
      comment: pulls.LineComment;
    }
  | { op: "editPending"; n: number; id: number; body: string }
  | { op: "deletePending"; n: number; id: number }
  | { op: "editPendingComment"; id: number; body: string }
  | { op: "deletePendingComment"; id: number }
  | {
      op: "submitPending";
      n: number;
      id: number;
      event: pulls.ReviewEvent;
      body: string | null;
      teams?: string[];
      reach?: ReachAsk | undefined;
    }
  | { op: "dismissReview"; n: number; id: number; message: string }
  | {
      op: "lineComment";
      n: number;
      comment: pulls.LineComment;
      reach?: ReachAsk | undefined;
    }
  | {
      op: "resolveThread";
      n: number;
      id: number;
      resolved: boolean;
      triage: boolean;
    }
  | {
      op: "enableAutoMerge";
      n: number;
      method: "merge" | "squash" | "rebase";
      title: string | null;
      message: string | null;
      admin: boolean;
      teams: string[];
      id: number | null;
    }
  | { op: "disableAutoMerge"; n: number; reason: string }
  | {
      op: "applySuggestions";
      n: number;
      old: string;
      new: string;
      comments: number[];
    }
  | {
      op: "reviewers";
      n: number;
      who: { login: string; kind: Kind }[];
      remove: boolean;
    }
  // From collab's queue consumer (pulls/consumer.ts):
  | {
      op: "commitRefs";
      commits: { oid: string; message: string }[];
      via?: { pull: number; commit: string };
    }
  | {
      op: "crossReferencedFrom";
      n: number;
      source: {
        type: string;
        number: number;
        title: string;
        pull: boolean;
        repo: string;
      };
    }
  | { op: "forkGone"; n: number; headKey: string };

function collabOp(
  db: pulls.PullDb,
  a: Actor,
  o: CollabOp,
  now: number,
): unknown {
  switch (o.op) {
    case "createIssue":
      return issues.createIssue(db, a, o, now);
    case "updateIssue":
      return issues.updateIssue(db, a, o.n, o.patch, now);
    case "labels":
      return issues.labelIssue(db, a, o.n, o.names, o.mode, now);
    case "assignees":
      return issues.assignIssue(db, a, o.n, o.who, o.mode, now);
    case "lock":
      return issues.setLock(db, a, o.n, o.locked, o.reason, now);
    case "comment":
      return issues.addComment(db, a, o.n, o.body, now, o.reach ?? {});
    case "editComment":
      return issues.editComment(db, a, o.id, o.body, now);
    case "deleteComment":
      return issues.deleteComment(db, a, o.id, now);
    case "react":
      return issues.react(db, a, o.subject, o.id, o.content, now);
    case "unreact":
      return issues.unreact(db, a, o.subject, o.id, o.reaction, o.admin, now);
    case "saveLabel":
      return issues.saveLabel(db, a, o.old, o, now);
    case "deleteLabel":
      return issues.deleteLabel(db, a, o.name, now);
    case "saveMilestone":
      return issues.saveMilestone(db, a, o.n, o, now);
    case "deleteMilestone":
      return issues.deleteMilestone(db, a, o.n, now);
    case "commitRefs":
      return issues.commitReferences(
        db,
        a,
        o.commits.slice(0, 100),
        now,
        o.via,
      );
    case "crossReferencedFrom":
      return issues.crossReferencedFrom(db, a, o.n, o.source, now);
    case "forkGone":
      return pulls.forkGone(db, a, o.n, o.headKey, now);
    case "openPull":
      return pulls.openPull(db, a, o.pull, now);
    case "updatePull":
      return pulls.updatePull(db, a, o.n, o.patch, o.base, now, o.draft);
    case "review":
      return pulls.submitReview(db, a, o.n, o, now);
    case "editReview":
      return pulls.editReview(db, a, o.n, o.id, o.body, now);
    case "startPending":
      return pending.startPending(db, a, o.n, o, now);
    case "addPendingComment":
      return pending.addPendingComment(db, a, o.n, o.id, o.comment, now);
    case "editPending":
      return pending.editPending(db, a, o.n, o.id, o.body, now);
    case "deletePending":
      return pending.deletePending(db, a, o.n, o.id).id;
    case "editPendingComment":
      return pending.editPendingComment(db, a, o.id, o.body, now);
    case "deletePendingComment":
      return pending.deletePendingComment(db, a, o.id, now);
    case "submitPending":
      return pending.submitPending(db, a, o.n, o.id, o, now);
    case "dismissReview":
      return pulls.dismissReview(db, a, o.n, o.id, o.message, now);
    case "lineComment":
      return pulls.addLineComment(db, a, o.n, o.comment, now, o.reach);
    case "resolveThread":
      return threads.resolveThread(db, a, o.n, o.id, o.resolved, o.triage, now);
    case "enableAutoMerge":
      return automerge.enableAutoMerge(db, a, o.n, o, now);
    case "disableAutoMerge":
      return automerge.disableAutoMerge(db, a, o.n, o.reason, now);
    case "applySuggestions":
      return pulls.applySuggestions(db, a, o.n, o, now);
    case "reviewers":
      return pulls.requestReviewers(db, a, o.n, o.who, o.remove, now);
  }
}

/** A job's rate-limit buckets in its Repo DO (accounts/ratelimit.ts). */
const jobRateKey = (j: { run: number; job: number; att: number }) =>
  `job:${j.run}:${j.job}:${j.att}:`;
