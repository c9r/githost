// A push's two halves in the repository's RepoDomain (system-design.md's Push): RepoService calls
// start before the engine sees a byte, and commit with what the engine answered. No byte of the
// pack passes through here.
//
// - start: authorize the write and each ref (can(): the role, ref scopes, protection's lock and
//   deletions, the merge queue's refs), reserve the bytes at the Tenant, open the receive (its row
//   and its expiry, in one transaction), and grant the engine the push. ≤ 2 subrequests: the
//   Tenant's role (once, however many refs) and the reservation.
// - commit: in one transactionSync, with no call: the receive taken (gone or past `exp`: the
//   client is told to push again), the engine's answer checked (packs it relied on still live, or
//   merged into a live repack,
//   branches at commits, protection's force and merge rules, path grants), the refs applied per
//   ref (or all, atomic) with their compare-and-swap, the pack recorded, `refs.pushed` events, and
//   the usage settle enqueued. A push that applied nothing leaves its pack to collection.
//
// refs/for/<branch>: each opens or updates a pull request in commit's transaction (git-propose.ts),
// at most Pulls.MAX_PROPOSALS a push; the ref itself is never stored.
//
// Push hooks (pushhooks/): start hands RepoService the registration and the engine its matchers;
// RepoService asks the hooks leaf between the engine's answer and commit; commit applies the
// verdict (refused refs, runs, the registration the push makes) in its transaction, and asks the
// client to push again if the registration changed since start.
//
// Interleaving: start awaits the Tenant twice. Requests run meanwhile; nothing here is read across
// those awaits except the live packs and HEAD, read after the last one.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type {
  GrantScope,
  Command as EngineCommand,
  TokensFound,
} from "@githost/engine/contract";
import { requireService } from "@githost/lib/claims";
import { HttpError, type RefusalCode } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RecordEvent from "../events/record.ts";
import type { Command } from "../packs/packs.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { holdsUnreadable } from "../packs/plan.ts";
import * as Protection from "../protection/protection.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as ProvenanceOps from "../provenance/provenance-ops.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import { recordedSession } from "../provenance/session.ts";
import { can, decidingClaims, subjectOf } from "../repo/can.ts";
import { mintPacksGrant, REQUEST_GRANT_MS } from "../repo/mint.ts";
import { engineScopes } from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "../refs/refs.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PushHooksJudge from "../pushhooks/pushhooks-judge.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import { pusherOf } from "../repo/acting.ts";
import * as GitPropose from "./git-propose.ts";
import { isRefName, ZERO_OID } from "../refs/refs.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as Leaked from "../repo/leaked.ts";
import * as SecretScanningSql from "../secret-scanning/secret-scanning-sql.ts";
import { TOKEN_TYPE_NAME } from "../secret-scanning/secret-scanning.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import { readPrefixes, storageKey } from "./git-fetch.ts";
import {
  pathRefusal,
  skippedRules,
  updateRefusal,
  type PushFacts,
} from "./git-push-checks.ts";
import {
  anonymous,
  GIT_PUSH,
  opened,
  type ReceiveCommit,
  type ReceiveStage,
  type ReceiveStart,
  type ReceiveStarted,
  type RefReport,
  type Report,
  refusalOf,
} from "./git.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import type * as TenantPort from "../repo/tenant-port.ts";

/** An import's refs/for refs: an import brings history, and opens no pull request (G-89). */
const REVIEWS_NOT_YET =
  "refs/for/* reviews aren't served by this host yet; push a branch and open a pull request";

const FOR = "refs/for/";
/** Main's words for a refs/for ref that names no branch, and for deleting one. */
const BAD_PROPOSAL = "bad pull request ref; push to refs/for/<branch>";
const NOTHING_TO_DELETE = "nothing to delete: refs/for/* is not stored";

/** git's own receive-pack's words (denyDeleteCurrent), as GitHub answers them for the default branch. */
function deletingDefault(ref: string): string {
  return `refusing to delete the current branch: ${ref}`;
}
const NOT_A_COMMIT = "a pull request must point to a commit";
const TOO_MANY_PROPOSALS = `this host accepts at most ${String(Pulls.MAX_PROPOSALS)} refs/for refs in one push`;

const PUSH_AGAIN = "push again";
/** A push past its upload window: what happened and the limit, and nothing more. */
const WINDOW_PASSED = "upload window passed";
/** A ref's status when its push's pack was bigger than the storage left. */
const STORAGE_LIMIT = "storage limit";

function tookTooLong(windowMs?: number): string {
  return windowMs === undefined
    ? "githost: this push took longer than its upload window"
    : `githost: this push took longer than its upload window (${String(Math.round(windowMs / 60_000))} minutes)`;
}

/**
 * Most ref updates one push (or import) applies. CPU sets it: the DO applies every update in one
 * transaction (two events, pull tracking, auto-merge each), and 9,000 took 9–18 s of a 30 s CPU
 * limit (crates/engine MAX_REF_UPDATES, the gateway's). git's 1 MiB command list holds about 10k,
 * so repo refuses past it before checking any.
 */
const MAX_REF_UPDATES = 5_000;
const TOO_MANY_UPDATES = `this host accepts at most ${String(MAX_REF_UPDATES)} ref updates in one push`;

/** A push's body is at most this (git's MAX_PUSH_BODY). */
const MAX_PUSH_BYTES = 100 * 1024 * 1024;
/**
 * Reserved for a push whose client sent its body chunked (git does past http.postBuffer, 1 MiB):
 * its size is unknown until stored, and the settle charges what it stored. The reservation is a
 * guard on the quota, not the charge, so it needn't be the cap: reserving the cap refused small
 * pushes near the quota and let few pushes run at once (rev-git).
 */
const UNDECLARED_PUSH_BYTES = 16 * 1024 * 1024;
/**
 * The slowest uplink a push's window is sized for (256 kbit/s): its receive lasts as long
 * as its body takes at this rate, and never less than REQUEST_GRANT_MS. A chunked push is sized as
 * the cap, since it may be.
 */
const SLOW_UPLINK_BYTES_PER_S = 32 * 1024;

/** What a push reserves at the Tenant: its declared length up to the cap, or the undeclared guess. */
function pushReservation(declared: number | null): number {
  return declared === null || declared === 0
    ? UNDECLARED_PUSH_BYTES
    : Math.min(declared, MAX_PUSH_BYTES);
}

/** How long a push's receive lasts: its body at the slow uplink's rate, at least 10 min. */
function pushWindowMs(declared: number | null): number {
  const bound =
    declared === null || declared === 0
      ? MAX_PUSH_BYTES
      : Math.min(declared, MAX_PUSH_BYTES);
  return Math.max(
    REQUEST_GRANT_MS,
    Math.ceil(bound / SLOW_UPLINK_BYTES_PER_S) * 1000,
  );
}
const HEADS = "refs/heads/";

/**
 * The Tenant's role, and for a job the grant of the agent that set its run going, each asked once per
 * request however many refs can() checks.
 */
function roleOnce(access: Repo.ContextAccess): Repo.ContextAccess {
  const ports = access.context.ports;
  let asked: ReturnType<typeof ports.tenant.role> | undefined;
  // One caller's, so always the same agent's.
  let granted: ReturnType<typeof ports.tenant.grant> | undefined;
  const tenant: typeof ports.tenant = {
    ...ports.tenant,
    role: (tenantId, q) => (asked ??= ports.tenant.role(tenantId, q)),
    grant: (homeId, accountId) =>
      (granted ??= ports.tenant.grant(homeId, accountId)),
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...ports, tenant } },
  };
}

/** can()'s refusal of one ref, in the client's words; null: allowed (with its bypass). */
async function refCheck(
  access: Repo.ContextAccess,
  c: Command,
): Promise<
  { error: string; code?: RefusalCode | undefined } | { bypass: boolean }
> {
  try {
    const answer = await can(access, "contents:write", {
      ref: c.ref,
      delete: c.new === ZERO_OID,
      create: c.old === ZERO_OID,
    });
    return { bypass: answer.bypass !== null };
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return { error: error.message, code: error.code };
    throw error;
  }
}

/** Every command reported refused: its own refusal, or `rest`'s. */
function refusedAll(
  commands: readonly Command[],
  refused: readonly RefReport[],
  rest: string,
  unpack = "ok",
  code?: RefusalCode,
): Report {
  const own = new Map(refused.map((r) => [r.ref, r]));
  return {
    unpack,
    refs: [
      ...refused,
      ...commands
        .filter((c) => !own.has(c.ref))
        .map((c) => ({ ref: c.ref, error: rest, code })),
    ],
  };
}

/** git's push, started: its claim, then openReceive. */
async function startReceive(
  access: Repo.ContextAccess,
  req: ReceiveStart,
): Promise<ReceiveStarted> {
  try {
    requireService(opened(access), GIT_PUSH);
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  const started = await openReceive(access, req);
  // Reported as a pack bigger than the storage left is: git prints a report's words, and nothing of
  // a 403 to the push itself.
  return "overLimit" in started
    ? {
        report: refusedAll(
          req.commands,
          started.refs,
          STORAGE_LIMIT,
          overLimitWords(started.overLimit),
          started.overLimit.limit?.code,
        ),
      }
    : started;
}

/**
 * The githost tokens a receive held, put on auth's queue to be ended (Leaked.send) before its commit; true
 * when there were none.
 */
async function leakedSent(
  access: Repo.ContextAccess,
  o: ReceiveCommit["outcome"],
): Promise<boolean> {
  return o.kind !== "received" || o.tokens.length === 0
    ? true
    : await Leaked.send(access, o.tokens, "a push");
}

/** A ref's status when push protection declines its push: GitHub's words, for a githost token. */
const PUSH_DECLINED = "push declined due to repository rule violations";

/**
 * The head of a refusal by push protection, as GitHub's says it (GH013), so a tool or an agent that reads
 * GitHub's reads this. `ref` is the push's first.
 */
function gh013(ref: string): string[] {
  return [
    `error: GH013: Repository rule violations found for ${ref}.`,
    "",
    "- GITHOST PUSH PROTECTION",
    "  —————————————————————————————————————————",
    "    Resolve the following violations before pushing again",
    "",
    "    - Push cannot contain secrets",
    "",
  ];
}

/** A location as GitHub's push protection lists one: the commit (9 characters), and `path:line` when in a file. */
function tokenLocation(f: TokensFound): string[] {
  const at =
    f.commit === undefined
      ? `- object: ${f.object.slice(0, 9)}`
      : `- commit: ${f.commit.slice(0, 9)}`;
  return f.path === undefined
    ? [at]
    : [
        at,
        `  path: ${f.path}${f.line === undefined ? "" : ":" + String(f.line)}`,
      ];
}

/**
 * What to tell someone whose push holds githost credentials, in GitHub's shape: a block for each, its locations,
 * and the URL where its pusher may allow it (`unblock`, its placeholder's page; null when there's none to give).
 * Never whose it is or whether it's live (rev-auth: the refusal is by form alone, so a push is no oracle for a
 * live token).
 */
function tokensWords(
  ref: string,
  found: readonly {
    readonly token: TokensFound;
    readonly unblock: string | null;
  }[],
  more: boolean,
  sent: boolean,
): string[] {
  return [
    ...gh013(ref),
    ...found.flatMap(({ token, unblock }) => [
      `      —— ${TOKEN_TYPE_NAME} ——————————————————————`,
      "       locations:",
      ...tokenLocation(token).map((w) => "         " + w),
      "",
      ...(unblock === null
        ? ["       (?) To push, remove secret from commit(s)."]
        : [
            "       (?) To push, remove secret from commit(s) or follow this URL to allow the secret.",
            "       " + unblock,
          ]),
      "",
    ]),
    ...(more ? ["      And more beyond these: none of it was kept.", ""] : []),
    sent
      ? "      If it's live, it's being revoked."
      : "      It couldn't be sent to be revoked just now: push again so it is.",
  ];
}

/** Why a push whose tokens were let through is refused when their revocation couldn't be queued. */
const TOKENS_UNSENT =
  "githost: this push holds a githost token, which couldn't be sent to be revoked just now, so none of the push was kept. Push again.";

/** A placeholder's id, as GitHub's: 27 random base62 characters. */
function placeholderId(): string {
  const alphabet =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = crypto.getRandomValues(new Uint8Array(27));
  return Array.from(bytes, (b) => alphabet[b % 62]).join("");
}

/** What opening a receive answers: as git's push is told, but a plan's refusal as the Tenant gave it. */
type ReceiveOpened =
  | ReceiveStarted
  | {
      readonly overLimit: TenantPort.OverLimit;
      /** The refs refused before storage was asked for. */
      readonly refs: readonly RefReport[];
    };

/**
 * A receive's start, its caller's claim already checked: git's push (startReceive), or a ref pointed
 * at an object stored already (objects-ops.ts), which is a push of an empty pack.
 */
async function openReceive(
  access: Repo.ContextAccess,
  req: ReceiveStart,
): Promise<ReceiveOpened> {
  const once = roleOnce(access);
  let paths;
  let admin;
  let act;
  let choosesDefault;
  try {
    const answer = await can(once, "contents:write");
    paths = answer.paths;
    admin = answer.role === "admin";
    act = answer.act;
    choosesDefault = RefsOps.mayChoose(answer);
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  // `-o githost.hooks=`: an admin's skip only, else the whole push is refused (main's git.ts).
  const hooksRefusal = PushHooksOps.optionRefusal(req.hooksOption, admin);
  if (hooksRefusal !== null)
    return {
      report: {
        ...refusedAll(req.commands, [], hooksRefusal),
        messages: [hooksRefusal],
      },
    };
  // Before any ref is checked: each check is work the cap exists to bound.
  if (req.commands.length > MAX_REF_UPDATES)
    return {
      report: refusedAll(
        req.commands,
        [],
        "too many ref updates",
        TOO_MANY_UPDATES,
      ),
    };
  // Each refs/for ref opens or updates a pull request in commit's one transaction: past the
  // bound, the whole push is refused before any is checked.
  if (
    req.commands.filter((c) => c.ref.startsWith(FOR)).length >
    Pulls.MAX_PROPOSALS
  )
    return { report: refusedAll(req.commands, [], TOO_MANY_PROPOSALS) };
  const refused: RefReport[] = [];
  const allowed: EngineCommand[] = [];
  const bypass: string[] = [];
  const seen = new Set<string>();
  // The default branch is what HEAD names and a clone checks out: deleting it would leave HEAD
  // naming nothing. Choose another default first (settings), then delete it.
  const current = "refs/heads/" + access.context.entity.defaultBranch;
  for (const c of req.commands) {
    const checked = !isRefName(c.ref)
      ? { error: "funny refname" }
      : seen.has(c.ref)
        ? { error: "duplicate ref" }
        : c.ref === current && c.new === ZERO_OID
          ? { error: deletingDefault(c.ref) }
          : c.ref.startsWith(FOR) && Pulls.proposalTarget(c.ref) === null
            ? { error: BAD_PROPOSAL }
            : c.ref.startsWith(FOR) && c.new === ZERO_OID
              ? { error: NOTHING_TO_DELETE }
              : await refCheck(once, c);
    seen.add(c.ref);
    if ("error" in checked) refused.push({ ref: c.ref, ...checked });
    else {
      allowed.push({ ref: c.ref, old: c.old, new: c.new });
      if (checked.bypass) bypass.push(c.ref);
    }
  }
  if (allowed.length === 0 || (req.atomic && refused.length > 0))
    return {
      report: refusedAll(req.commands, refused, "atomic push failed"),
    };

  const { context } = access;
  const repo = context.entity;
  // Deleting refs sends no pack, and an account past its limit may still do it, to free space.
  const deletes = req.commands.every((c) => c.new === ZERO_OID);
  const reserved = deletes ? 0 : pushReservation(req.declared);
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: reserved,
    use: "push",
    deletes,
  });
  if (!held.ok) return { overLimit: held, refs: refused };

  const now = Date.now();
  const id = crypto.randomUUID();
  const prefix = storageKey(repo.repoId);
  const key = `${prefix}/${String(now)}-${crypto.randomUUID()}.pack`;
  const windowMs = pushWindowMs(req.declared);
  const exp = now + windowMs;
  // An older RepoService's staged push (git.ts ReceiveStart.staged): its upload made here, as then,
  // and owned by the receive from the transaction that records both.
  const upload =
    req.staged && !deletes
      ? await context.env.packs.createMultipartUpload(`packs/${key}`)
      : undefined;
  const recorded = (): PacksSql.Val[] =>
    context.storage.transactionSync(() => {
      // Not the hidden packs (clone-carries.md, step 2): what a push builds on is then always in a
      // pack a clone is given, so no push makes a ref reach into a hidden one.
      const listed = PacksSql.select(context.sql).filter((p) => !p.hidden);
      PacksSql.insertReceive(context.sql, {
        id,
        packKey: key,
        reservation: held.reservationId,
        exp,
        sealHash: access.sealHash ?? null,
        startedAt: now,
        reserved,
        listed: listed.map((p) => p.key),
        uploadId: upload?.uploadId ?? null,
      });
      QueueSql.enqueue<PacksActor.ReceiveExpireMessage>(
        context.sql,
        { type: "packs/receive-expire", id },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: exp },
      );
      return listed;
    });
  let packs: PacksSql.Val[];
  try {
    packs = recorded();
  } catch (error) {
    // Never owned: ended here.
    await upload?.abort().catch(() => undefined);
    throw error;
  }
  const keys = packs.map((p) => p.key);
  const scope: GrantScope = {
    read: readPrefixes(keys, prefix),
    keys,
    // The reclaim list's keys: the engine retires those not listed live, and revives a live one
    // (a pack put back, reclaim-ops putBack).
    forget: PacksSql.selectForget(context.sql),
  };
  const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
    purpose: "push",
    for: subjectOf(access).accountId,
    repo: prefix,
    write: prefix,
    scope,
    // A call's grant: the engine checks it once, when the call opens (its own egress token, six
    // hours, carries the upload after), and refuses one past 10 minutes. Only the receive's exp
    // follows the push's window.
    rid: crypto.randomUUID(),
  });
  const headRef = "refs/heads/" + context.entity.defaultBranch;
  const headOid = RefsSql.select(context.sql, headRef)?.oid;
  const subject = subjectOf(access);
  const hooks = PushHooksOps.startOf(
    context.sql,
    repo.repoId,
    {
      name: subject.login ?? "anonymous",
      kind: subject.kind === "agent" ? "agent" : "user",
    },
    {
      admin,
      skip: req.hooksOption === "skip",
    },
    now,
  );
  return {
    started: {
      id,
      notice: held.notice,
      uploadId: upload?.uploadId ?? null,
      engine: {
        grant,
        scope,
        key,
        commands: allowed,
        objects: packs.reduce((n, p) => n + p.objects, 0),
        bytes: packs.reduce((n, p) => n + p.bytes, 0),
        head: headOid === undefined ? null : { ref: headRef, oid: headOid },
        hooks: PushHooksJudge.specOf(hooks.registration),
        pathGrant: engineScopes(paths.scopes),
        // Push protection for githost's own tokens: those this pusher took a bypass for don't refuse it, and with
        // the repository's push protection off none does (they're still revoked).
        tokens: {
          allow:
            subject.accountId === null
              ? []
              : SecretScanningSql.allowedFor(
                  context.sql,
                  subject.accountId,
                  now,
                ),
          report: !repo.settings.secretScanningPushProtection,
        },
      },
      refused,
      bypass,
      scopes: paths.scopes,
      admin,
      act,
      choosesDefault,
      hooks,
    },
  };
}

/**
 * A push's pack outgrew what RepoService holds (push-via-r2.md): its upload, made now, and owned by
 * the receive from the transaction that records it, so the receive's expiry aborts it. Asked only
 * once RepoService has read past MAX_DIRECT, whatever git declared (at githost.ai's edge, a push
 * comes with no length). 410 when the receive has ended, its upload aborted then. One R2 call.
 */
async function stageReceive(
  access: Repo.ContextAccess,
  req: ReceiveStage,
): Promise<{ uploadId: string }> {
  requireService(opened(access), GIT_PUSH);
  const { context } = access;
  const key = PacksSql.receiveKey(context.sql, req.id);
  const ended = (): never => {
    throw new HttpError({
      status: 410,
      type: "receive-ended",
      message: "githost: this push's receive has ended; push again",
    });
  };
  if (key === null) return ended();
  const upload = await context.env.packs.createMultipartUpload(`packs/${key}`);
  const kept = context.storage.transactionSync(() =>
    PacksSql.setReceiveUpload(context.sql, req.id, upload.uploadId, Date.now()),
  );
  if (!kept) {
    await upload.abort().catch(() => undefined);
    return ended();
  }
  return { uploadId: upload.uploadId };
}

/**
 * A push's commit. A pack stored bigger than what its start reserved (an undeclared length's
 * guess) reserves the rest first, as main refuses a pack bigger than the storage left: refused
 * there, nothing applies. One more Tenant call, only then; its hold is released once the settle
 * charges the whole pack.
 */
async function commitReceive(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
): Promise<Report> {
  requireService(opened(access), GIT_PUSH);
  const { context } = access;
  const o = req.outcome;
  const sent = await leakedSent(access, o);
  const reserved = PacksSql.receiveReserved(context.sql, req.id);
  if (
    reserved === null ||
    o.kind !== "received" ||
    o.error !== null ||
    !o.stored ||
    o.bytes <= reserved
  )
    return applyReceive(access, req, sent);
  const repo = context.entity;
  const more = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: o.bytes - reserved,
    use: "push",
  });
  if (!more.ok) return applyReceive(access, req, sent, overLimitWords(more));
  const report = applyReceive(access, req, sent);
  PacksActor.enqueueSettleOf(
    context.sql,
    "receive-more:" + req.id,
    more.reservationId,
    0,
  );
  return report;
}

/**
 * A receive's commit, its caller's claim already checked: git's push (commitReceive), api's import
 * (imports-ops.ts), which checks and stores its pack as a push does, or a ref pointed at an object
 * stored already (objects-ops.ts).
 */
function applyReceive(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
  /** Whether the githost tokens it held went to be ended (leakedSent). */
  sent: boolean,
  overLimit?: string,
): Report {
  const { context } = access;
  const { sql } = context;
  const subject = subjectOf(access);
  /** The receive's pack key, once it's taken. */
  let stagedKey: string | undefined;
  return context.storage.transactionSync((): Report => {
    const report = applyIn();
    // A pack written to R2 before the engine saw it is there whatever the engine answered: garbage
    // unless this commit listed it, in this same transaction, so no refusal, duplicate or early end
    // leaves an object nothing names. A reason given on the way (a refusal's) stays.
    if (
      req.staged &&
      stagedKey !== undefined &&
      !PacksSql.isRecorded(sql, stagedKey)
    )
      PacksSql.insertGarbage(sql, stagedKey, "not taken", Date.now());
    return report;
  });
  function applyIn(): Report {
    const now = Date.now();
    // The engine retired the grant's forget keys before it checked anything, whatever it answered.
    if (req.outcome.kind === "received")
      PacksSql.dropForgotten(sql, req.outcome.forgotten);
    const receive = PacksSql.takeReceive(sql, req.id);
    // Gone: the expiry ran first, and released it.
    if (receive === undefined)
      return refusedAll(
        req.commands,
        req.refused,
        WINDOW_PASSED,
        tookTooLong(),
      );
    stagedKey = receive.packKey;
    const end = (
      reason: string,
      rest: string,
      unpack = "ok",
      refusals: readonly RefReport[] = [],
      messages: readonly string[] = [],
    ): Report => {
      PacksActor.expireReceive(context, receive, reason, now);
      const report = refusedAll(
        req.commands,
        [...req.refused, ...refusals],
        rest,
        unpack,
      );
      return messages.length === 0
        ? report
        : { ...report, messages: [...messages] };
    };
    if (now > receive.exp)
      return end(
        "receive expired",
        WINDOW_PASSED,
        tookTooLong(receive.exp - receive.startedAt),
      );
    const o = req.outcome;
    if (o.kind === "stalled") return end("push stalled", "stalled", o.error);
    if (o.kind === "too-large")
      return end("engine class too small", PUSH_AGAIN, o.error);
    // Push protection: a githost credential refused the whole push, nothing kept; its holders' Accounts end it.
    // Each gets a placeholder its pusher may take a bypass for (GitHub's unblock URL), but only once its
    // revocation is queued, and not when there were more than could be named: no bypass lets those through.
    if (o.tokens.length > 0 && o.error !== null) {
      const pusher = sent && !o.tokensMore ? subject.accountId : null;
      const origin = context.env.PUBLIC_ORIGIN.replace(/\/+$/, "");
      const placed = o.tokens.map((token) => ({
        token,
        placeholder: pusher === null ? null : placeholderId(),
      }));
      if (pusher !== null) {
        SecretScanningSql.prune(sql, now);
        SecretScanningSql.insertPlaceholders(
          sql,
          placed.flatMap(({ token, placeholder }) =>
            placeholder === null
              ? []
              : [
                  {
                    placeholder,
                    hash: token.hash,
                    pusher,
                    commit: token.commit ?? null,
                    path: token.path ?? null,
                    line: token.line ?? null,
                  },
                ],
          ),
          now,
        );
      }
      return end(
        "githost credentials found",
        PUSH_DECLINED,
        "ok",
        [],
        tokensWords(
          req.commands[0]?.ref ?? "this push",
          placed.map(({ token, placeholder }) => ({
            token,
            unblock:
              placeholder === null
                ? null
                : req.repoPath === null
                  ? `${origin}/api/v3 (POST /repos/{owner}/{repo}/secret-scanning/push-protection-bypasses, placeholder_id ${placeholder})`
                  : `${origin}/${req.repoPath}/security/secret-scanning/unblock-secret/${placeholder}`,
          })),
          o.tokensMore,
          sent,
        ),
      );
    }
    // Tokens the engine let through (a bypass, or push protection off) land only with their revocation queued.
    if (o.tokens.length > 0 && !sent)
      return end(
        "githost credentials not sent to be revoked",
        PUSH_AGAIN,
        "ok",
        [],
        [TOKENS_UNSENT],
      );
    if (o.error !== null)
      return end("unpack failed", "unpacker error", o.error);
    // Bigger than the storage left (commitReceive): refused whole, its pack collected.
    if (overLimit !== undefined)
      return end("storage limit", STORAGE_LIMIT, overLimit);
    // A pack a rewrite replaced: the rewrite dropped what was unreachable at its roots, and the
    // engine may have found this push's tip or a reference only there. Refused as stale, as the
    // gateway does (reclaim_gone; rev-engine's E3): its copy lists it `merged`, which mustn't count.
    const rewritten = PacksSql.selectRewritten(sql);
    if (o.used.some((k) => rewritten.has(k)))
      return end(
        "packs rewritten during the push",
        "githost: the repository's storage was rewritten during this push; push again",
      );
    // A pack a repack merged since is gone, but every object it held is in a listed pack still
    // (the repack's output, or a kept pack), so what the engine checked against it stands:
    // background maintenance never refuses a push, however many repacks ran during it. Only a pack
    // gone otherwise asks the client to push again.
    const packs = PacksSql.select(sql);
    const live = new Set(packs.map((p) => p.key));
    // Packs whose every object names only what packs a clone is given hold: unmarked or a move's,
    // and what a repack merged into one.
    const closed = new Set(
      packs
        .filter((p) => !p.hidden && !holdsUnreadable(p))
        .flatMap((p) => [p.key, ...(p.merged ?? [])]),
    );
    const merged = new Set(packs.flatMap((p) => p.merged ?? []));
    const repacked = PacksSql.selectRepacked(
      sql,
      o.used.filter((k) => !live.has(k) && !merged.has(k)),
    );
    if (!o.used.every((k) => live.has(k) || merged.has(k) || repacked.has(k)))
      return end(
        "packs rewritten during the push",
        "githost: the repository was repacked during this push; push again",
      );

    // The hooks judged by a registration another push has replaced since start: go again.
    const hooked = req.hooks;
    if (hooked !== null && !PushHooksOps.judgedByCurrent(sql, hooked))
      return end(
        "hooks changed during the push",
        PUSH_AGAIN,
        "ok",
        [],
        [
          "githost: the repository's push hooks changed during this push; push again",
        ],
      );
    const hookLines = [...PushHooksOps.messagesOf(hooked)];
    const hookRefused = new Map(hooked?.refused ?? []);
    // Every run the leaf made is recorded, and a new register.ts counted, whatever then applies.
    if (hooked !== null)
      PushHooksOps.recordVerdict(
        sql,
        hooked,
        subject.login ?? "anonymous",
        now,
      );

    const facts: PushFacts = {
      tips: new Map(o.tips.map((t) => [t.oid, t])),
      protect: new Map(o.protect.map((p) => [p.ref, p])),
      outside: new Map(o.outside.map((p) => [p.ref, p])),
      githost: o.githost,
      changed: new Map(o.changed.map((c) => [c.ref, c.changed])),
    };
    const changed = facts.changed;
    const rules = ProtectionSql.list(sql).map(Protection.summary);
    const refusals: RefReport[] = [];
    const going: Refs.Command[] = [];
    const bypass = new Set(req.bypass);
    // refs/for refs become pull requests, never refs: protection and path grants are a branch's. What
    // one changes outside its pusher's paths only keeps secrets from its runs (ci-dispatch-ops.ts).
    const proposing: Command[] = [];
    // Deletions of refs already gone: nothing moves, so nothing is judged or logged. Stock
    // receive-pack reports them ok with a warning (receive-pack.c update()), and mirror tools
    // send them.
    const gone: string[] = [];
    for (const c of req.commands) {
      if (
        c.old === ZERO_OID &&
        c.new === ZERO_OID &&
        !c.ref.startsWith(FOR) &&
        RefsSql.select(sql, c.ref) === undefined
      ) {
        gone.push(c.ref);
        continue;
      }
      if (c.ref.startsWith(FOR)) {
        if (facts.tips.get(c.new)?.kind === "commit") proposing.push(c);
        else refusals.push({ ref: c.ref, error: NOT_A_COMMIT });
        continue;
      }
      const own = updateRefusal(
        c,
        facts,
        rules,
        req.scopes,
        (oid) => RefsSql.wasTip(sql, oid),
        req.admin,
      );
      // githost's own policy first, then the hooks (main's order).
      const hook = hookRefused.get(c.ref);
      const refusal = own ?? (hook === undefined ? null : { error: hook });
      if (refusal !== null) refusals.push({ ref: c.ref, ...refusal });
      else
        going.push({
          name: c.ref,
          old: c.old,
          new: c.new,
          peeled: facts.tips.get(c.new)?.peeled ?? null,
          forced: facts.protect.get(c.ref)?.forced,
          ...(bypass.has(c.ref) ? { reason: "bypass" as const } : {}),
          skipped: skippedRules(c, facts, rules, bypass.has(c.ref), req.admin),
          changed: changed.get(c.ref) ?? null,
        });
    }
    if (
      going.length + proposing.length + gone.length === 0 ||
      (req.atomic && refusals.length > 0)
    )
      return end(
        "push refused",
        "atomic push failed",
        "ok",
        refusals,
        hookLines,
      );

    const claims = decidingClaims(access.claims);
    const session = recordedSession(
      context.env.PUBLIC_ORIGIN,
      req.session,
      subject.login,
      claims !== undefined && "session" in claims ? claims.session : null,
    );
    // The ref log names a job's push github-actions[bot] (can()'s act); what follows (events, pulls'
    // provenance, overlap lines) is for an account, and a job is none.
    const actor: Repo.Actor | null =
      subject.accountId === null
        ? null
        : { accountId: subject.accountId, ownerId: subject.ownerId };
    const write: Refs.Write = {
      act: req.act,
      reason: "push",
      session,
      // Not when a ref was refused: it may be the one that would have been chosen, and the engine
      // looked for the hooks there.
      choosesDefault:
        req.choosesDefault && req.refused.length + refusals.length === 0,
      // Its check saw no hidden pack. A listed pack with a mark other than a move's (a made object's, a
      // refused push's) may itself name what only a hidden one holds, so what it relied on there
      // (a thin pack's base, a tip pointed at with no pack) leaves the hidden packs to be marked.
      ...(o.used.every((k) => closed.has(k)) ? { visibleOnly: true } : {}),
    };
    const results =
      going.length === 0
        ? []
        : RefsOps.apply(access, going, write, now, req.atomic);
    const applied = going.filter((_, i) => results[i]?.ok === true);
    // A stopped agent's save (can.ts checkStopped: only new ended/ refs reach here) is audited by
    // itself, beside the ref log's row: who saved what where, and whose stop it was saved under.
    const stopped =
      claims !== undefined &&
      (claims.kind === "agent" || claims.kind === "user") &&
      claims.stopped !== undefined
        ? claims.stopped
        : undefined;
    if (stopped !== undefined)
      for (const u of applied)
        console.log(
          JSON.stringify({
            event: "stopped-save",
            repoId: context.entity.repoId,
            ref: u.name,
            commit: u.new,
            accountId: subject.accountId,
            login: subject.login,
            stoppedBy: stopped.by,
            stoppedAt: stopped.at,
            session,
          }),
        );
    // The registration this push makes, only with its default branch's update (main's applied(ref)).
    if (hooked !== null) {
      const registered = applied.find(
        (u) => u.name === hooked.registration?.ref,
      );
      if (registered !== undefined) {
        PushHooksOps.registerIfApplied(
          sql,
          hooked,
          {
            act: write.act,
            ref: registered.name,
            old: registered.old,
            new: registered.new,
            pull: null,
          },
          now,
        );
      }
    }
    // An atomic push whose update failed applies nothing, its proposals included (main's).
    const proposed = proposeAll(
      access,
      req,
      proposing,
      facts,
      write,
      req.atomic && results.some((r) => !r.ok),
      now,
    );
    // What was made through the API and waited for a ref has one now (objects-ops.ts).
    if (applied.length > 0)
      ObjectsSql.forget(
        sql,
        applied.map((u) => u.new),
      );
    // Provenance: the pack's commits are this push's (pushed_by), each first one kept, in the
    // transaction that moved the refs naming them, with the ref that carried each (provenance-ops).
    // A refs/for push brings its commits in by the pull request's head, so a merge that lands them
    // later (a fast-forward, a rebase's originals) finds them already this pusher's. A push that
    // moved nothing and proposed nothing attributes nothing.
    if (applied.length > 0 || proposed.opened > 0)
      ProvenanceSql.recordCommits(
        sql,
        o.commits,
        write,
        RefsSql.lastLogSeq(sql),
        now,
        "push",
        ProvenanceOps.carriedRefs(
          [...applied, ...proposed.heads],
          context.entity.defaultBranch,
          o.carriedBy === null
            ? null
            : {
                commits: o.commits,
                commands: req.commands,
                carriedBy: o.carriedBy,
              },
        ),
      );
    // Each update goes through the one recorder, which feeds the payer's Tenant (the push feed) and
    // notify; RefsOps.apply set pushed_at and sent the repository's facts. What one push fans out
    // to is bounded (pushFanout): a push of many tags records none for its tags, and past the
    // first MAX_PUSH_WORKFLOWS refs the events start no workflow runs.
    const fanout = pushFanout(
      applied.map((u) => u.name),
      "refs/heads/" + context.entity.defaultBranch,
    );
    const act = ActsSql.put(sql, write.act);
    for (const u of applied)
      if (!fanout.quiet.has(u.name))
        RecordEvent.event(
          context,
          {
            type: "refs.pushed",
            actor,
            subject: { kind: "ref", id: u.name },
            payload: {
              ref: u.name,
              old: u.old,
              new: u.new,
              forced: u.forced ?? null,
              // Why it moved, as the ref log says it (the feed reads it).
              reason: write.reason,
              session,
              // Provenance (the push webhook's): the pusher's kind and chain, and the pack's
              // trailer sessions (≤20, the engine's; `sessionsTruncated`: it had more).
              kind: Acts.kindOf(write.act),
              chain: [...write.act.chain],
              ...(o.sessions.length === 0 ? {} : { sessions: [...o.sessions] }),
              ...(o.sessionsTruncated ? { sessionsTruncated: true } : {}),
              ...(fanout.runless.has(u.name) ? { workflowsSkipped: true } : {}),
            },
          },
          now,
          { act },
        );
    if (applied.some((u) => fanout.quiet.has(u.name) && RefsSql.keeps(u)))
      ReplicationOps.recordTagsReplaced(context, context.entity, now);
    // Pulls' provenance: the open pulls a pushed branch heads keep the push's session option and
    // its pack's trailer sessions, as the pusher's (a few pulls per branch, local rows).
    const urls = [...(session === null ? [] : [session]), ...o.sessions];
    if (actor !== null && urls.length > 0)
      for (const u of applied)
        if (u.name.startsWith(HEADS) && u.new !== ZERO_OID)
          ProvenanceSql.addPullSessions(
            sql,
            PullsSql.selectOpenPullsWithHead(
              sql,
              context.entity.repoId,
              u.name.slice(HEADS.length),
              // Every one: opening or reopening a pull refuses a branch's MAX_TRACKING + 1st open
              // pull (pulls-ops.ts), so a branch never heads more than this reads.
              PullsOps.MAX_TRACKING,
            ),
            urls,
            actor.accountId,
            now,
          );
    if ((applied.length > 0 || proposed.opened > 0) && o.stored) {
      // With the pack, not the refs: a push that only opens a pull request brings its files too.
      // One pack for every ref of the push, so it holds the refused ones' commits too.
      const opened = new Set(
        proposed.refs.flatMap((r) => ("ok" in r ? [r.ref] : [])),
      );
      const reached = new Set([
        ...applied.map((u) => u.new),
        ...proposing.filter((c) => opened.has(c.ref)).map((c) => c.new),
      ]);
      const stray = req.commands
        .map((c) => c.new)
        .filter((oid) => oid !== ZERO_OID && !reached.has(oid));
      // Refused before the engine had the push: which commits came for them, nobody recorded.
      if (req.refused.length > 0) stray.push(PacksSql.UNKNOWN_TIP);
      PacksSql.insert(
        sql,
        {
          key: receive.packKey,
          objects: o.objects,
          bytes: o.bytes,
          agent: subject.login ?? "anonymous",
          cut: o.cut,
          merged: null,
          stray,
        },
        // The packs listed when the receive opened (main's state.packs): a pack listed since may
        // share objects with this one. Not `used`, the few the check relied on, which counted
        // every push to a repository of two packs or more as duplicated (rev-engine's E5).
        {
          kind: "counted",
          duplicates: o.duplicates,
          against: receive.listed ?? o.used,
        },
        now,
      );
      JobsOps.noteInsert(sql, now);
      PacksActor.enqueueSettle(context, receive, o.bytes);
    } else {
      if (o.stored)
        PacksSql.insertGarbage(sql, receive.packKey, "no ref applied", now);
      PacksActor.enqueueSettle(context, receive, 0);
    }
    // The other open work on the files its branches and proposals change, for the pusher now
    // (overlaps, §5): one page of rows, local SQL, nothing written, ≤ 5 lines.
    const told = OverlapsOps.pushLines(
      context,
      [...applied, ...proposed.heads],
      actor,
      now,
    );
    const ignored =
      o.sessionsIgnored === 0
        ? []
        : [
            "provenance: sessions_ignored=" +
              String(o.sessionsIgnored) +
              " (Agent-Session trailers that aren't valid session URLs)",
          ];
    const links = [...keptLinks(applied, now), ...proposed.links];
    return {
      unpack: "ok",
      refs: [
        ...req.refused,
        ...refusals,
        ...results.map((r): RefReport =>
          r.ok ? { ref: r.name, ok: true } : { ref: r.name, error: r.reason },
        ),
        ...gone.map((ref): RefReport => ({ ref, ok: true })),
        ...proposed.refs,
      ],
      ...(hookLines.length +
        told.lines.length +
        fanout.lines.length +
        ignored.length +
        gone.length ===
      0
        ? {}
        : {
            messages: [
              ...gone.map(() => "warning: deleting a non-existent ref"),
              ...hookLines,
              ...fanout.lines,
              ...ignored,
              ...told.lines,
            ],
          }),
      ...(told.link === null ? {} : { link: told.link }),
      ...(links.length === 0 ? {} : { links }),
    };
  }
}

/**
 * What a push that took commits back (a forced update or a deletion) tells the pusher, who may have
 * done it to remove a secret: until when githost keeps them, that anyone who reads the repository can
 * still get them meanwhile, where they're listed, and, if they held a secret, to change it first
 * and then remove them for good (rev-auth's line). Two lines however many refs. Pure.
 */
function keptLinks(
  applied: readonly Refs.Command[],
  now: number,
): { text: string; path: string; root?: true }[] {
  const [first, ...more] = applied.filter(RefsSql.keeps);
  if (first === undefined) return [];
  const until = new Date(now + RESTORE_WINDOW_MS).toLocaleDateString("en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return [
    {
      text:
        "githost keeps the replaced commits until " +
        until +
        ", and anyone who can read this repository can still get them",
      path:
        "/activity" +
        (more.length === 0 ? "?ref=" + encodeURIComponent(first.name) : ""),
    },
    {
      text: "If they held a secret, change it first, then have an administrator remove them for good",
      path: "/docs/api/archived-refs#removing-one-for-good",
      root: true,
    },
  ];
}

/**
 * What a push's refs/for refs did: each ref's report, a link per pull, and how many took. `heads`:
 * each pull's own ref (refs/pull/<n>/head) at the pushed commit, with the paths the engine found
 * for its refs/for ref, so the push's overlap lines (OverlapsOps.pushLines) tell of the proposal too.
 */
interface ProposedAll {
  readonly refs: readonly RefReport[];
  readonly links: { text: string; path: string }[];
  readonly heads: readonly Refs.Command[];
  readonly opened: number;
}

/**
 * The push's refs/for refs, each opening or updating its pull request (git-propose.ts) in its own
 * savepoint inside the push's transaction, so one refused (a base that isn't a branch, nothing to
 * merge, a title too long) refuses only its ref. `refuseAll`: an atomic push that applied nothing.
 * A signed-out push never gets here (start's can()).
 */
function proposeAll(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
  proposing: readonly Command[],
  facts: PushFacts,
  write: Refs.Write,
  refuseAll: boolean,
  now: number,
): ProposedAll {
  const acting = pusherOf(access, write);
  if (proposing.length === 0)
    return { refs: [], links: [], heads: [], opened: 0 };
  if (refuseAll || acting === null)
    return {
      refs: proposing.map((c) => ({ ref: c.ref, error: "atomic push failed" })),
      links: [],
      heads: [],
      opened: 0,
    };
  const refs: RefReport[] = [];
  const links: { text: string; path: string }[] = [];
  const heads: Refs.Command[] = [];
  for (const c of proposing) {
    const target = Pulls.proposalTarget(c.ref);
    if (target === null) {
      refs.push({ ref: c.ref, error: BAD_PROPOSAL });
      continue;
    }
    const base = target.base;
    try {
      const { sql } = access.context;
      const done = access.context.storage.transactionSync(() =>
        GitPropose.propose(
          access,
          acting,
          {
            base,
            topic: target.topic ?? req.propose.topic ?? "",
            head: c.new,
            title:
              req.propose.title ??
              facts.tips.get(c.new)?.subject ??
              "Pull request for " + base,
            description: req.propose.description,
            pastPaths:
              pathRefusal(req.scopes, facts.outside.get(c.ref), (oid) =>
                RefsSql.wasTip(sql, oid),
              ) !== null,
          },
          now,
        ),
      );
      refs.push({ ref: c.ref, ok: true });
      links.push({
        text:
          (done.created ? "Opened" : "Updated") +
          " pull request #" +
          String(done.number) +
          " (" +
          c.ref +
          ")",
        path: "/pull/" + String(done.number),
      });
      heads.push({
        name: "refs/pull/" + String(done.number) + "/head",
        old: ZERO_OID,
        new: c.new,
        changed: facts.changed.get(c.ref) ?? null,
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      refs.push({
        ref: c.ref,
        error: "pull request failed: " + error.message,
      });
    }
  }
  return { refs, links, heads, opened: links.length };
}

/** The receive a commit is for (RepoService sets it): lets the commit present its start's claim. */
const RECEIVE_HEADER = "x-githost-receive";

/** As GitHub: a push of more tags than this records no events for its tags. */
const MAX_PUSH_TAG_EVENTS = 3;

/**
 * Refs of one push whose events start workflow runs, at most, the default branch always among
 * them: the rest get their events, marked `workflowsSkipped`, so one push never queues hundreds.
 */
const MAX_PUSH_WORKFLOWS = 20;

/**
 * What one push's events leave out: `quiet`, refs that get none (every tag when the push carries
 * more than MAX_PUSH_TAG_EVENTS); `runless`, refs whose events start no runs (past the first
 * MAX_PUSH_WORKFLOWS); and the pusher's lines saying so. Each ref still moves and is in the log.
 * Pure.
 */
function pushFanout(
  refs: readonly string[],
  head: string,
): { quiet: Set<string>; runless: Set<string>; lines: string[] } {
  const tags = refs.filter((r) => r.startsWith("refs/tags/"));
  const quiet = new Set(tags.length > MAX_PUSH_TAG_EVENTS ? tags : []);
  const runless = new Set<string>();
  let left = MAX_PUSH_WORKFLOWS;
  for (const r of refs) {
    if (r === head || quiet.has(r)) continue;
    if (left > 0) left -= 1;
    else runless.add(r);
  }
  const n = (k: number, one: string, many: string) =>
    `${String(k)} ${k === 1 ? one : many}`;
  return {
    quiet,
    runless,
    lines: [
      ...(quiet.size > 0
        ? [
            `githost: ${n(quiet.size, "tag", "tags")} in this push got no events (no webhooks, workflows or feed entries): a push of more than ${String(MAX_PUSH_TAG_EVENTS)} tags creates none for its tags`,
          ]
        : []),
      ...(runless.size > 0
        ? [
            `githost: ${n(runless.size, "ref", "refs")} in this push got events but start no workflow runs: githost starts runs for at most ${String(MAX_PUSH_WORKFLOWS)} refs a push`,
          ]
        : []),
    ],
  };
}

export {
  openReceive,
  PUSH_AGAIN,
  pushFanout,
  applyReceive,
  commitReceive,
  leakedSent,
  MAX_PUSH_BYTES,
  MAX_REF_UPDATES,
  pushReservation,
  pushWindowMs,
  RECEIVE_HEADER,
  refCheck,
  REVIEWS_NOT_YET,
  roleOnce,
  stageReceive,
  startReceive,
  TOO_MANY_UPDATES,
  tookTooLong,
  UNDECLARED_PUSH_BYTES,
};
