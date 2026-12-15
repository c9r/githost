// GitHub's git database writes. An object is made by the engine from its parts and stored as a pack of
// its own; a ref is then pointed at one, which is a push of objects already here: it goes through the
// receive git's pushes go through (git-receive.ts), with an empty pack, so protection, path grants,
// push hooks, overlap, events and the ref log are the push's own and there is one set of checks.
//
// What a ref, a commit's parent or a tag may name: this repository's own. Its packs can hold commits
// that aren't (a fork lists its parent's; history a force push dropped, until reclaim), so a commit
// counts only when a ref, a kept tip, a pull request or a made object is at it or reaches it. One
// that's merely stored is answered exactly as one that isn't there.
import type * as Acts from "../acts/acts.ts";
import type { CodeActions } from "@githost/engine/contract";
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import { hold, release } from "../commits/commits-ops.ts";
import { codeGrant } from "../code/code-ops.ts";
import {
  applyReceive,
  openReceive,
  PUSH_AGAIN,
  roleOnce,
} from "../git/git-receive.ts";
import { judgePush, outcomeOf } from "../git/git-service.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { leafOf } from "../pushhooks/pushhooks-write.ts";
import { isRefName, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Objects from "./objects.ts";
import { MAX_UNUSED_BYTES, MAX_UNUSED_OBJECTS } from "./objects.ts";
import * as ObjectsSql from "./objects-sql.ts";

/** Tries before giving up on storage being rewritten, or a ref that keeps moving, under a call. */
const TRIES = 2;
/**
 * The tips a commit is looked for from: the default branch's, then by name. Past them it reads as
 * missing, though a push could still name it.
 */
const MAX_TIPS = 10_000;
/** The least a make reserves: a small request can still rewrite wide trees. The settle charges what's stored. */
const MIN_RESERVE = 64 * 1024;
/** git's pack of no objects. */
const EMPTY_PACK_BYTES = 32;
const FOR = "refs/for/";

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

const invalid = (message: string): never => fail(422, "validation", message);

/** Whether a ref, a kept tip, a pull request or a made object is at `oid` itself. */
function isOwn(context: Repo.Context, oid: Repo.Oid): boolean {
  return (
    ObjectsSql.isMade(context.sql, oid) ||
    PacksSql.isRoot(context.sql, [...RefsSql.ROOTS, ...PullsSql.ROOTS], oid)
  );
}

function tipsOf(context: Repo.Context): Repo.Oid[] {
  const { sql, entity } = context;
  const refs = RefsSql.selectTips(
    sql,
    "refs/heads/" + entity.defaultBranch,
    MAX_TIPS,
  );
  return [...refs, ...ObjectsSql.selectCommits(sql, MAX_TIPS - refs.length)];
}

/** The ids `ask` names that must be this repository's own commits, and aren't at a root of its. */
function strangersOf(context: Repo.Context, ask: Objects.Ask): Repo.Oid[] {
  const named =
    ask.kind === "commit"
      ? ask.parents
      : ask.kind === "tree" && ask.base !== null
        ? [ask.base]
        : ask.kind === "tag" && ask.target === "commit"
          ? [ask.object]
          : [];
  return [...new Set(named)].filter((oid) => !isOwn(context, oid));
}

/** The engine's object: the people `ask` leaves out filled in. */
function completed(
  ask: Objects.Ask,
  caller: Objects.Who,
  now: number,
): Objects.MakeObject {
  const who = (w: Objects.Who): Objects.MakeWho => ({
    name: w.name,
    email: w.email,
    time: w.time ?? Math.floor(now / 1000),
    offset: w.offset ?? 0,
  });
  switch (ask.kind) {
    case "blob":
    case "tree":
      return ask;
    case "commit": {
      const author = who(ask.author ?? caller);
      return {
        ...ask,
        author,
        committer: ask.committer === undefined ? author : who(ask.committer),
      };
    }
    case "tag":
      return { ...ask, tagger: who(ask.tagger ?? caller) };
  }
}

/** Refused while the repository holds its limit of made objects nothing points at. */
function requireRoom(context: Repo.Context): void {
  const unused = ObjectsSql.selectUnused(context.sql);
  if (unused.objects >= MAX_UNUSED_OBJECTS || unused.bytes >= MAX_UNUSED_BYTES)
    invalid(
      "this repository holds as many objects that no ref reaches as it may (" +
        String(MAX_UNUSED_OBJECTS) +
        " objects or 1 GiB made through the API): point a ref at them, or wait for them to expire, 7 days after they were made",
    );
}

/**
 * POST /objects: make one object, as `bytes` of request asked. Its pack is listed and its row kept in
 * one transaction, so reclaim can't take it between.
 */
async function make(
  access: Repo.ContextAccess,
  req: Objects.MakeRequest,
  bytes: number,
): Promise<Objects.Made> {
  const { context } = access;
  const { sql } = context;
  const answer = await can(access, "contents:write");
  const { subject } = answer;
  const id = subject.accountId;
  // A job's token acts for no account, so nobody's name could go on what it makes.
  if (id === null)
    return fail(403, "forbidden", "making an object needs an account");
  requireRoom(context);
  const { object } = req;
  // A tag of a tag: the tag object must be this repository's own, as a commit must.
  if (
    object.kind === "tag" &&
    object.target === "tag" &&
    !isOwn(context, object.object)
  )
    invalid("object is not a valid tag");
  const login =
    subject.login ??
    (await context.ports.directory.logins([id])).get(id) ??
    fail(403, "forbidden", "making an object needs an account with a login");
  const strangers = strangersOf(context, object);
  const tips = strangers.length === 0 ? [] : tipsOf(context);

  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: Math.max(MIN_RESERVE, bytes),
    use: "push",
  });
  if (!held.ok) fail(403, "over-limit", held.message);
  let receive: PacksSql.Receive | undefined;
  try {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const now = Date.now();
      const key = `${storageKey(repo.repoId)}/${String(now)}-${crypto.randomUUID()}.pack`;
      receive = hold(context, receive, held.reservationId, key, now);
      const listed = PacksSql.select(sql).map((p) => p.key);
      const r = await context.ports.engine.code<CodeActions["make"]["answer"]>(
        await codeGrant(context, id, "push"),
        "make",
        {
          key,
          api: req.api,
          object: completed(
            object,
            gitIdentity(login, id, context.env.PUBLIC_ORIGIN),
            now,
          ),
          tips,
          strangers,
        },
      );
      if (!r.ok) return fail(422, "validation", r.message);
      const { oid, kind, pack, names, value } = r.value;
      const live = receive;
      const done = context.storage.transactionSync(
        (): "made" | "expired" | "rewritten" => {
          const at = Date.now();
          // What it names, or is, may have been read from a pack a rewrite has replaced since,
          // without it: made again from the packs listed now.
          const rewritten = PacksSql.selectRewritten(sql);
          if (listed.some((k) => rewritten.has(k))) {
            if (pack !== null)
              PacksSql.insertGarbage(sql, key, "packs rewritten", at);
            return "rewritten";
          }
          requireRoom(context);
          const taken = PacksSql.takeReceive(sql, live.id);
          if (taken === undefined) return "expired";
          if (pack !== null) {
            PacksSql.insert(
              sql,
              {
                key,
                objects: pack.objects,
                bytes: pack.bytes,
                agent: login,
                cut: null,
                merged: null,
              },
              // The engine left out what any listed pack holds.
              { kind: "counted", duplicates: 0, against: listed },
              at,
            );
            JobsOps.noteInsert(sql, at);
          }
          PacksActor.enqueueSettle(context, taken, pack?.bytes ?? 0);
          ObjectsSql.keep(
            sql,
            {
              oid,
              kind,
              objects: pack?.objects ?? 0,
              bytes: pack?.bytes ?? 0,
            },
            names,
            at,
          );
          // Who brought the commit in: the push that lands it carries no pack to read it from.
          if (kind === "commit")
            ProvenanceSql.recordCommits(
              sql,
              [oid],
              {
                act: { ...answer.act, login },
                reason: "push",
                session: null,
                chain: subject.chain,
                login,
              },
              RefsSql.lastLogSeq(sql),
              at,
            );
          return "made";
        },
      );
      if (done === "rewritten") continue;
      receive = undefined;
      if (done === "expired")
        fail(409, "conflict", "this took too long; try it again");
      return { oid, kind, value };
    }
    return fail(
      409,
      "conflict",
      "the repository's storage was being rewritten; try again",
    );
  } catch (error) {
    release(context, receive, held.reservationId);
    throw error;
  }
}

/** POST /objects/ref: point a ref at an object stored already, as a push of it. */
async function point(
  asked: Repo.ContextAccess,
  req: Objects.PointRequest,
): Promise<Objects.Pointed> {
  const { ref, oid } = req;
  if (!isRefName(ref) || ref.split("/").length < 3)
    invalid(
      "Reference name must start with 'refs/' and contain at least two slashes",
    );
  if (ref.startsWith(FOR))
    invalid(
      "refs/for/ opens a pull request when it's pushed with git, and keeps no ref: POST …/pulls opens one here",
    );
  const access = roleOnce(asked);
  const { context } = access;
  const { sql } = context;
  let reason = ref + " kept moving";
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const old = RefsSql.select(sql, ref)?.oid;
    const answer = await can(access, "contents:write", {
      ref,
      create: old === undefined,
    });
    if (req.create && old !== undefined) invalid("Reference already exists");
    if (!req.create && old === undefined) invalid("Reference does not exist");
    const own = isOwn(context, oid);
    const r = await context.ports.engine.code<CodeActions["reach"]["answer"]>(
      await codeGrant(context, answer.subject.accountId),
      "reach",
      {
        oid,
        tips: own ? [] : tipsOf(context),
        ...(old === undefined || req.force ? {} : { old }),
      },
    );
    if (!r.ok) return fail(422, "validation", r.message);
    const { kind, known, forward } = r.value;
    if (kind === null || !(own || known))
      return invalid("Object does not exist");
    if (old === oid) return { ref, oid, kind };
    if (old !== undefined && !req.force && forward !== true)
      invalid("Update is not a fast forward");
    const error = await push(access, { ref, old: old ?? ZERO_OID, new: oid });
    if (error === null) return { ref, oid, kind };
    reason = error;
    // Only what a fresh look can change is tried again.
    if (
      !error.includes(PUSH_AGAIN) &&
      (RefsSql.select(sql, ref)?.oid ?? ZERO_OID) === (old ?? ZERO_OID)
    )
      invalid(error);
  }
  return fail(409, "conflict", reason + "; try again");
}

/** A push of `command` with no pack. → why it was refused, or null when it moved the ref. */
async function push(
  access: Repo.ContextAccess,
  command: { ref: string; old: Repo.Oid; new: Repo.Oid },
): Promise<string | null> {
  const { context } = access;
  const commands = [command];
  const opened = await openReceive(access, {
    commands,
    atomic: true,
    declared: EMPTY_PACK_BYTES,
    hooksOption: null,
  });
  if ("refused" in opened)
    return fail(403, "over-limit", opened.message ?? "push refused");
  if ("report" in opened) return refusalIn(opened.report);
  const s = opened.started;
  const answer = await context.ports.engine.receiveNothing(s.engine);
  const hooks = await judgePush(leafOf(context), s, answer);
  return refusalIn(
    applyReceive(access, {
      id: s.id,
      atomic: true,
      commands: s.engine.commands,
      refused: s.refused,
      bypass: s.bypass,
      scopes: s.scopes,
      hooksRule: s.hooksRule,
      admin: s.admin,
      outcome: outcomeOf(answer),
      hooks,
      session: null,
      propose: { title: null, description: null, topic: null },
    }),
  );
}

/** The one ref's refusal, with what its hooks said, or null. */
function refusalIn(report: ReturnType<typeof applyReceive>): string | null {
  const [one] = report.refs;
  if (one === undefined || !("error" in one)) return null;
  if (report.unpack !== "ok") return report.unpack;
  return [one.error, ...(report.messages ?? [])].join("\n");
}

export { make, point };
