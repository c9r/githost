// The releases aspect's ops: who may see and change releases and their assets (can(): contents:read
// to read, contents:write for drafts and every write), and the writes, each one transaction after
// its one can(). A release's tag is created at its target, through RefsOps.apply (the ref write's
// one door), when the release is published and the tag doesn't exist yet; a draft's tag waits for
// its publishing, as GitHub's does. Deleting a release leaves its tag.
//
// Bounds: every op makes at most 1 subrequest, can()'s Tenant call, and a create or an update that
// names a commit no branch or tag is at one more, the engine's read of it. A read that must know whether
// the caller may also write (drafts) asks can() twice over one Tenant answer (readerMayWrite). An
// asset's R2 bytes are deleted after the transaction, by the actor queue (releases-actor.ts).
//
// Interleaving: each write's can() awaits (the Tenant); its transaction re-reads every row it
// depends on.
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import { grantWith } from "../code/code-ops.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Events from "../events/events.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { isRefName, ZERO_OID } from "../refs/refs.ts";
import { authorOf } from "../repo/acting.ts";
import { can, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Tenant from "../repo/tenant-port.ts";
import * as ReleasesActor from "./releases-actor.ts";
import * as ReleasesSql from "./releases-sql.ts";
import type * as Releases from "./releases.ts";
import {
  assetKey,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_TAGS_ASKED,
  STALE_UPLOAD_MS,
} from "./releases.ts";
import { overLimit } from "../repo/over-limit.ts";

const TAGS = "refs/tags/";
const HEADS = "refs/heads/";
const OID = /^[0-9a-f]{40}$/;

/** The refusal a release's tag or an asset's name that's taken gets (GitHub's code). */
const ALREADY_EXISTS = "already_exists";
const BAD_TARGET = "target_commitish must be a branch, a tag or a commit here";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const notFound = (what: string): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " not found",
  });
};

/** Whether a can() refusal is one a caller who may read gets for a write (not a missing repository). */
const isWriteRefusal = (e: unknown): boolean =>
  e instanceof HttpError && (e.status === 401 || e.status === 403);

/**
 * `access` with its Tenant's role asked at most once: the first answer serves every can() after it,
 * so a read can ask contents:read and contents:write for one subrequest.
 */
function askingOnce(access: Repo.ContextAccess): Repo.ContextAccess {
  const { ports } = access.context;
  let answer: ReturnType<Tenant.Port["role"]> | undefined;
  const tenant: Tenant.Port = {
    ...ports.tenant,
    role: (tenantId, q) => (answer ??= ports.tenant.role(tenantId, q)),
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...ports, tenant } },
  };
}

/**
 * contents:read, or the refusal can() gives (not-found for a caller who can't read the repository);
 * then whether the caller may write too, which shows drafts. One subrequest at most.
 */
async function readerMayWrite(access: Repo.ContextAccess): Promise<boolean> {
  const once = askingOnce(access);
  await can(once, "contents:read");
  try {
    await can(once, "contents:write");
    return true;
  } catch (error) {
    if (isWriteRefusal(error)) return false;
    throw error;
  }
}

/**
 * contents:write (on `ref` when the write creates it). A caller who may not write a draft learns
 * nothing of it: not-found, as for a missing release.
 */
async function writer(
  access: Repo.ContextAccess,
  hidden: boolean,
  what: string,
  ref: string | undefined,
): Promise<CanAnswer> {
  try {
    return await can(
      access,
      "contents:write",
      ref === undefined ? {} : { ref, create: true },
    );
  } catch (error) {
    if (hidden && isWriteRefusal(error)) return notFound(what);
    throw error;
  }
}

/** Whether `tag` names a tag git would take: refs/tags/<tag> a valid ref name. */
function validTag(tag: string): boolean {
  return tag.length > 0 && tag.length <= 255 && isRefName(TAGS + tag);
}

/**
 * The commit `target` names: a branch's tip or a tag's commit, by full ref name or by name (a branch
 * first), or a 40-hex id that's a branch's tip or `commit`, which the engine found here (commitAt).
 */
function targetTip(
  sql: Repo.Context["sql"],
  target: string,
  commit: Repo.Oid | undefined,
): Repo.Oid | undefined {
  if (OID.test(target))
    return target === commit || ReleasesSql.branchAt(sql, target) !== undefined
      ? target
      : undefined;
  const names =
    target.startsWith(HEADS) || target.startsWith(TAGS)
      ? [target]
      : [HEADS + target, TAGS + target];
  for (const name of names) {
    const ref = isRefName(name) ? RefsSql.select(sql, name) : undefined;
    if (ref !== undefined) return ref.peeled ?? ref.oid;
  }
  return undefined;
}

/**
 * `target` when it's the id of a commit here that only the engine can tell (no branch is at it), and
 * the release's tag is still to be made from it. The caller may write by now. One subrequest, or none.
 */
async function commitAt(
  context: Repo.Context,
  tag: string,
  target: string | undefined,
): Promise<Repo.Oid | undefined> {
  const { sql } = context;
  if (
    target === undefined ||
    !OID.test(target) ||
    RefsSql.select(sql, TAGS + tag) !== undefined ||
    ReleasesSql.branchAt(sql, target) !== undefined
  )
    return undefined;
  const found = await context.ports.engine.code<readonly (object | null)[]>(
    await grantWith(context, null, "code", []),
    "commits",
    { oids: [target] },
  );
  if (!found.ok)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: found.message,
    });
  return found.value[0] == null ? undefined : target;
}

/**
 * latest_at for a write asking `make` of a release as it will be: undefined leaves it. A draft asked
 * to be the latest is, once published, since publishing it makes it the newest. 422 for a prerelease.
 */
function latestAt(
  make: Releases.MakeLatest | undefined,
  will: { readonly draft: boolean; readonly prerelease: boolean },
  now: number,
): number | null | undefined {
  if (make === undefined) return undefined;
  if (make === "false") return -1;
  if (make === "true" && will.prerelease)
    invalid("make_latest: a prerelease can't be the latest release");
  return make === "legacy" || will.draft ? null : now;
}

/** Whether a tag needs creating for this release now: it's published and its tag doesn't exist. */
function tagToCreate(
  sql: Repo.Context["sql"],
  tag: string,
  draft: boolean,
): string | undefined {
  const ref = TAGS + tag;
  return !draft && RefsSql.select(sql, ref) === undefined ? ref : undefined;
}

/**
 * What a release's event keeps of it, for a webhook sent after the release is deleted: its facts,
 * not its notes, which run to any length. A draft's name stays out, since readers who couldn't see the draft read the event.
 */
const keptOf = (r: ReleasesSql.Row) => ({
  target: r.target,
  name: r.draft !== 0 ? null : r.name,
  draft: r.draft !== 0,
  prerelease: r.prerelease !== 0,
  authorId: r.authorId,
  createdAt: r.createdAt,
  publishedAt: r.publishedAt,
});

function releaseEvent(
  context: Repo.Context,
  type: Extract<Events.Type, `releases.${string}`>,
  act: Acts.Def,
  releaseId: number,
  now: number,
  /** The release; undefined to read it as it stands. */
  row?: ReleasesSql.Row | undefined,
  /** What an edit did beside editing: unpublished it, or made a published prerelease a release. */
  turned?: "unpublished" | "released" | undefined,
): void {
  const r =
    row ?? ReleasesSql.selectRow(context.sql, releaseId) ?? notFound("release");
  RecordEvent.event(
    context,
    {
      type,
      // A job's too, by the id its other writes have.
      actor:
        act.accountId === null
          ? null
          : { accountId: act.accountId, ownerId: act.ownerId },
      subject: { kind: "release", id: String(r.releaseId) },
      payload: {
        releaseId: r.releaseId,
        tag: r.tag,
        was: keptOf(r),
        ...(turned === undefined ? {} : { [turned]: true }),
      },
    },
    now,
    { act: ActsSql.put(context.sql, act) },
  );
}

/**
 * Inside the caller's transaction: when the release's tag doesn't exist, check its target (422
 * otherwise) and, unless it's a draft, create the tag at the target's tip (reason "release"),
 * recorded as a push of it is.
 */
function settleTag(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  tag: string,
  target: string,
  /** commitAt's answer. */
  commit: Repo.Oid | undefined,
  draft: boolean,
  checked: string | undefined,
  now: number,
): void {
  const { context } = access;
  const ref = TAGS + tag;
  if (RefsSql.select(context.sql, ref) !== undefined) return;
  const oid = targetTip(context.sql, target, commit) ?? invalid(BAD_TARGET);
  if (draft) return;
  // The tag went away while can() was asked, which then didn't check creating it: never create a
  // ref the caller wasn't checked for. They ask again, and that check covers it.
  if (checked !== ref)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: ref + " changed while creating the release; try again",
    });
  // The tag starts CI runs of what it's at, so a writer limited to some paths (a job's token too)
  // makes it only where someone else already put a branch or a tag.
  const was = RefsSql.wasTip(context.sql, oid);
  if (answer.paths.limited && !was.ok)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "target_commitish: " + was.why,
    });
  const actor = authorOf(answer);
  const write: Refs.Write = {
    act: answer.act,
    reason: "release",
    session: null,
  };
  const [result] = RefsOps.apply(
    access,
    [
      {
        name: ref,
        old: ZERO_OID,
        new: oid,
        forced: false,
        skipped: answer.skipped,
      },
    ],
    write,
    now,
    true,
  );
  if (result?.ok !== true)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: ref + " moved while creating it",
    });
  RecordEvent.event(
    context,
    {
      type: "refs.pushed",
      actor,
      subject: { kind: "ref", id: ref },
      payload: {
        ref,
        old: ZERO_OID,
        new: oid,
        forced: false,
        reason: "release",
        session: null,
      },
    },
    now,
    { act: ActsSql.put(context.sql, write.act) },
  );
}

/** `GET /releases`: newest first by id; drafts and uploading assets only to a caller who may write. */
async function listReleases(
  access: Repo.ContextAccess,
  q: {
    readonly before: number | undefined;
    readonly limit: number;
    readonly skip: number;
  },
): Promise<Releases.List> {
  const drafts = await readerMayWrite(access);
  const items = ReleasesSql.list(access.context.sql, { ...q, drafts });
  const last = items.at(-1);
  return {
    items,
    next:
      items.length === q.limit && last !== undefined
        ? String(last.releaseId)
        : null,
    latest: ReleasesSql.selectLatestRow(access.context.sql)?.releaseId ?? null,
  };
}

/**
 * `GET /releases/tags?tag=…`: the published releases of up to MAX_TAGS_ASKED tags (a tags page's),
 * drafts never. contents:read, at most one subrequest; 422 for more tags than that.
 */
async function releasesOfTags(
  access: Repo.ContextAccess,
  tags: readonly string[],
): Promise<{ readonly items: readonly Releases.OfTag[] }> {
  await can(access, "contents:read");
  if (tags.length > MAX_TAGS_ASKED)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `at most ${String(MAX_TAGS_ASKED)} tags a request`,
    });
  return {
    items:
      tags.length === 0 ? [] : ReleasesSql.ofTags(access.context.sql, tags),
  };
}

/**
 * `GET /releases/:id`, `/releases/tags/:tag`, `/releases/latest`: a draft, and an asset still
 * uploading, only to a writer.
 */
async function getRelease(
  access: Repo.ContextAccess,
  which: Releases.Which,
): Promise<Releases.Val> {
  const write = await readerMayWrite(access);
  const release = ReleasesSql.select(access.context.sql, which, write);
  if (release === undefined || (release.draft && !write))
    return notFound("Release");
  return release;
}

/**
 * A release's text bounds, as main's: tag and target 250 characters, name 1,000, body 125,000. A
 * list page carries every release's body, so an unbounded one would make each page as large as
 * its writers chose.
 */
const TEXT_BOUNDS = {
  tag: 250,
  target: 250,
  name: 1000,
  body: 125_000,
} as const;

/** 422 for a field past its bound. */
function boundText(fields: Releases.Patch): void {
  const over = (
    key: keyof typeof TEXT_BOUNDS,
    value: string | null | undefined,
  ) => {
    if (typeof value === "string" && value.length > TEXT_BOUNDS[key])
      invalid(
        (key === "tag"
          ? "tag_name"
          : key === "target"
            ? "target_commitish"
            : key) +
          " is longer than " +
          String(TEXT_BOUNDS[key]) +
          " characters",
      );
  };
  over("tag", fields.tag);
  over("target", fields.target);
  over("name", fields.name);
  over("body", fields.body);
}

/** `POST /releases`: 422 for a bad tag or target, or a tag that already has a release. */
async function createRelease(
  access: Repo.ContextAccess,
  create: Releases.Create,
  now: number,
): Promise<Releases.Val> {
  const { context } = access;
  boundText(create);
  if (!validTag(create.tag)) invalid("tag_name is not a valid tag name");
  const draft = create.draft ?? false;
  const checked = tagToCreate(context.sql, create.tag, draft);
  const answer = await writer(access, false, "Release", checked);
  const actor = authorOf(answer);
  const commit = await commitAt(context, create.tag, create.target);
  return context.storage.transactionSync(() => {
    if (ReleasesSql.selectRowByTag(context.sql, create.tag) !== undefined)
      invalid(ALREADY_EXISTS);
    const target = create.target ?? context.entity.defaultBranch;
    settleTag(access, answer, create.tag, target, commit, draft, checked, now);
    const prerelease = create.prerelease ?? false;
    const made = ReleasesSql.insert(context.sql, {
      repoId: context.entity.repoId,
      tag: create.tag,
      target,
      name: create.name ?? null,
      body: create.body ?? null,
      draft,
      prerelease,
      author: actor,
      createdAt: now,
      publishedAt: draft ? null : now,
      latestAt: latestAt(create.makeLatest, { draft, prerelease }, now) ?? null,
    });
    releaseEvent(context, "releases.created", answer.act, made.releaseId, now);
    if (!draft)
      releaseEvent(
        context,
        "releases.published",
        answer.act,
        made.releaseId,
        now,
      );
    return made;
  });
}

/** `PATCH /releases/:id`: publishing a draft sets publishedAt and creates its tag if it must. */
async function updateRelease(
  access: Repo.ContextAccess,
  releaseId: number,
  patch: Releases.Patch,
  now: number,
): Promise<Releases.Val> {
  const { context } = access;
  boundText(patch);
  if (patch.tag !== undefined && !validTag(patch.tag))
    invalid("tag_name is not a valid tag name");
  const before =
    ReleasesSql.selectRow(context.sql, releaseId) ?? notFound("Release");
  const checked = tagToCreate(
    context.sql,
    patch.tag ?? before.tag,
    patch.draft ?? before.draft !== 0,
  );
  const answer = await writer(access, before.draft !== 0, "Release", checked);
  const commit = await commitAt(
    context,
    patch.tag ?? before.tag,
    patch.target ?? before.target,
  );
  return context.storage.transactionSync(() => {
    const current =
      ReleasesSql.selectRow(context.sql, releaseId) ?? notFound("Release");
    const tag = patch.tag ?? current.tag;
    const draft = patch.draft ?? current.draft !== 0;
    const target = patch.target ?? current.target;
    if (tag !== current.tag) {
      const holder = ReleasesSql.selectRowByTag(context.sql, tag);
      if (holder !== undefined && holder.releaseId !== releaseId)
        invalid(ALREADY_EXISTS);
    }
    if (tag !== current.tag || target !== current.target || !draft)
      settleTag(access, answer, tag, target, commit, draft, checked, now);
    const wasDraft = current.draft !== 0;
    const updated =
      ReleasesSql.update(context.sql, releaseId, {
        tag: patch.tag,
        target: patch.target,
        name: patch.name,
        body: patch.body,
        draft: patch.draft,
        prerelease: patch.prerelease,
        publishedAt:
          wasDraft && !draft ? now : !wasDraft && draft ? null : undefined,
        latestAt: latestAt(
          patch.makeLatest,
          { draft, prerelease: patch.prerelease ?? current.prerelease !== 0 },
          now,
        ),
      }) ?? notFound("Release");
    const wasPrerelease = current.prerelease !== 0;
    const prerelease = patch.prerelease ?? wasPrerelease;
    releaseEvent(
      context,
      "releases.edited",
      answer.act,
      updated.releaseId,
      now,
      undefined,
      !wasDraft && draft
        ? "unpublished"
        : !wasDraft && wasPrerelease && !prerelease
          ? "released"
          : undefined,
    );
    if (wasDraft && !draft)
      releaseEvent(
        context,
        "releases.published",
        answer.act,
        updated.releaseId,
        now,
      );
    return updated;
  });
}

/** `DELETE /releases/:id`: its rows go now, its assets' bytes after (queued); its tag stays. */
async function deleteRelease(
  access: Repo.ContextAccess,
  releaseId: number,
  now: number,
): Promise<void> {
  const { context } = access;
  const before =
    ReleasesSql.selectRow(context.sql, releaseId) ?? notFound("Release");
  const answer = await writer(access, before.draft !== 0, "Release", undefined);
  context.storage.transactionSync(() => {
    const gone =
      ReleasesSql.remove(context.sql, releaseId) ?? notFound("Release");
    ReleasesActor.enqueueDelete(
      context,
      gone.assetIds.map((id) => assetKey(gone.release.repoId, id)),
      now,
    );
    ReleasesActor.enqueueSettle(
      context,
      "release-gone:" + String(releaseId),
      -gone.bytes,
      undefined,
      now,
    );
    releaseEvent(
      context,
      "releases.deleted",
      answer.act,
      gone.release.releaseId,
      now,
      gone.release,
    );
  });
}

/** `GET /releases/:id/assets`: its assets, at most LISTED_ASSETS (uploading ones only to a writer). */
async function listAssets(
  access: Repo.ContextAccess,
  releaseId: number,
): Promise<readonly Releases.AssetVal[]> {
  return (await getRelease(access, { kind: "id", releaseId })).assets;
}

/** An asset and whether its release is a draft; not-found when either is missing. */
function assetOf(
  access: Repo.ContextAccess,
  assetId: number,
): { readonly asset: Releases.AssetVal; readonly draft: boolean } {
  const { sql } = access.context;
  const asset = ReleasesSql.selectAsset(sql, assetId) ?? notFound("Asset");
  const release =
    ReleasesSql.selectRow(sql, asset.releaseId) ?? notFound("Asset");
  return { asset, draft: release.draft !== 0 };
}

/** `GET /releases/assets/:id`: an uploading asset, or a draft's, only to a writer. */
async function getAsset(
  access: Repo.ContextAccess,
  assetId: number,
): Promise<Releases.AssetVal> {
  const write = await readerMayWrite(access);
  const { asset, draft } = assetOf(access, assetId);
  if (!write && (draft || asset.state !== "uploaded")) return notFound("Asset");
  return asset;
}

/** An asset's name: 1 to 255 characters, no slashes or control characters. */
function checkAssetName(name: string): void {
  if (name.length === 0 || name.length > 255 || /[\\/\p{Cc}]/u.test(name))
    invalid(
      "name must be 1 to 255 characters, without slashes or control characters",
    );
}

function checkLabel(label: string | null | undefined): void {
  if (typeof label === "string" && label.length > 255)
    invalid("label must be at most 255 characters");
}

/** `PATCH /releases/assets/:id {name?, label?}`: 422 for a name the release already has. */
async function updateAsset(
  access: Repo.ContextAccess,
  assetId: number,
  patch: Releases.AssetPatch,
  now: number,
): Promise<Releases.AssetVal> {
  const { context } = access;
  if (patch.name !== undefined) checkAssetName(patch.name);
  checkLabel(patch.label);
  const { draft } = assetOf(access, assetId);
  await writer(access, draft, "Asset", undefined);
  return context.storage.transactionSync(() => {
    const asset =
      ReleasesSql.selectAsset(context.sql, assetId) ?? notFound("Asset");
    if (patch.name !== undefined && patch.name !== asset.name) {
      const holder = ReleasesSql.selectAssetByName(
        context.sql,
        asset.releaseId,
        patch.name,
      );
      if (holder !== undefined) invalid(ALREADY_EXISTS);
    }
    return (
      ReleasesSql.updateAsset(
        context.sql,
        assetId,
        { name: patch.name, label: patch.label },
        now,
      ) ?? notFound("Asset")
    );
  });
}

/** `DELETE /releases/assets/:id`: its row now, its bytes after (queued). */
async function deleteAsset(
  access: Repo.ContextAccess,
  assetId: number,
  now: number,
): Promise<void> {
  const { context } = access;
  const { draft } = assetOf(access, assetId);
  await writer(access, draft, "Asset", undefined);
  context.storage.transactionSync(() => {
    const gone =
      ReleasesSql.deleteAsset(context.sql, assetId) ?? notFound("Asset");
    ReleasesActor.enqueueSettle(
      context,
      "asset-gone:" + String(gone.assetId),
      -gone.bytes,
      undefined,
      now,
    );
    ReleasesActor.enqueueDelete(
      context,
      [assetKey(gone.repoId, gone.assetId)],
      now,
    );
  });
}

/**
 * `POST /releases/:id/assets/reserve` (RepoService, on the caller's seal): a new `uploading` asset
 * and the R2 key its bytes go to. 422 for a name the release has (unless it's an upload that died
 * STALE_UPLOAD_MS ago, which this replaces), a release with MAX_ASSETS, or bytes outside 1 to 2 GiB.
 */
async function reserveAsset(
  access: Repo.ContextAccess,
  releaseId: number,
  reserve: Releases.AssetReserve,
  now: number,
): Promise<Releases.AssetReserved> {
  const { context } = access;
  checkAssetName(reserve.name);
  checkLabel(reserve.label);
  if (
    !Number.isSafeInteger(reserve.bytes) ||
    reserve.bytes < 1 ||
    reserve.bytes > MAX_ASSET_BYTES
  )
    invalid("an asset is 1 byte to 2 GiB");
  if (
    reserve.contentType.length === 0 ||
    reserve.contentType.length > 255 ||
    /\p{Cc}/u.test(reserve.contentType)
  )
    invalid("contentType must be 1 to 255 characters");
  const before =
    ReleasesSql.selectRow(context.sql, releaseId) ?? notFound("Release");
  const actor = authorOf(
    await writer(access, before.draft !== 0, "Release", undefined),
  );
  // The owner's storage plan, as main's storageRoom: refused past it, before anything is written.
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: reserve.bytes,
    use: "release-asset",
  });
  if (!held.ok) throw overLimit(held);
  return context.storage.transactionSync(() => {
    const release =
      ReleasesSql.selectRow(context.sql, releaseId) ?? notFound("Release");
    const replaced: string[] = [];
    const same = ReleasesSql.selectAssetByName(
      context.sql,
      releaseId,
      reserve.name,
    );
    if (same !== undefined) {
      if (same.state !== "uploading" || same.updatedAt + STALE_UPLOAD_MS > now)
        invalid(ALREADY_EXISTS);
      ReleasesSql.deleteAsset(context.sql, same.assetId);
      replaced.push(assetKey(same.repoId, same.assetId));
      ReleasesActor.enqueueSettle(
        context,
        "asset-gone:" + String(same.assetId),
        -same.bytes,
        undefined,
        now,
      );
    }
    if (ReleasesSql.countAssets(context.sql, releaseId) >= MAX_ASSETS)
      invalid("a release has at most " + String(MAX_ASSETS) + " assets");
    const asset = ReleasesSql.insertAsset(context.sql, {
      repoId: release.repoId,
      releaseId,
      name: reserve.name,
      label: reserve.label ?? null,
      contentType: reserve.contentType,
      bytes: reserve.bytes,
      uploader: actor,
      now,
    });
    ReleasesSql.bump(context.sql, releaseId);
    ReleasesActor.enqueueDelete(context, replaced, now);
    ReleasesActor.enqueueExpireUpload(context, asset.assetId, now);
    // Counted while its row exists: the reserve settled as the row goes in.
    ReleasesActor.enqueueSettle(
      context,
      "asset:" + String(asset.assetId),
      asset.bytes,
      held.reservationId,
      now,
    );
    return { asset, key: assetKey(asset.repoId, asset.assetId) };
  });
}

/**
 * `POST /releases/assets/:id/complete` (RepoService, for the uploader): the bytes are in R2, so the
 * asset is `uploaded`. 422 when R2 holds another size than was reserved; completing twice answers
 * the same. No subrequest: the reserve checked the uploader, and only RepoService's claim gets here.
 */
function completeAsset(
  access: Repo.ContextAccess,
  assetId: number,
  complete: Releases.AssetComplete,
  uploader: Repo.AccountId,
  now: number,
): Releases.AssetVal {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const asset =
      ReleasesSql.selectAsset(context.sql, assetId) ?? notFound("Asset");
    if (asset.uploader.accountId !== uploader) notFound("Asset");
    if (complete.bytes !== asset.bytes)
      invalid(
        "the upload has " +
          String(complete.bytes) +
          " bytes, not the " +
          String(asset.bytes) +
          " reserved",
      );
    if (asset.state === "uploaded") return asset;
    return (
      ReleasesSql.updateAsset(
        context.sql,
        assetId,
        { state: "uploaded" },
        now,
      ) ?? notFound("Asset")
    );
  });
}

/**
 * `POST /releases/assets/:id/abort` (RepoService, for the uploader): an upload that failed is
 * removed now, its bytes uncounted and its R2 key deleted by the queue, so the name is free for a
 * retry at once. An asset already uploaded, or gone, is left as it is.
 */
function abortAsset(
  access: Repo.ContextAccess,
  assetId: number,
  uploader: Repo.AccountId,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const asset = ReleasesSql.selectAsset(context.sql, assetId);
    if (asset === undefined || asset.state !== "uploading") return;
    if (asset.uploader.accountId !== uploader) notFound("Asset");
    ReleasesSql.deleteAsset(context.sql, assetId);
    ReleasesActor.enqueueSettle(
      context,
      "asset-gone:" + String(assetId),
      -asset.bytes,
      undefined,
      now,
    );
    ReleasesActor.enqueueDelete(
      context,
      [assetKey(asset.repoId, assetId)],
      now,
    );
  });
}

/**
 * `POST /releases/assets/:id/download` (RepoService, on the caller's seal): contents:read (a
 * draft's assets, write), one download counted, and where the bytes are.
 */
async function downloadAsset(
  access: Repo.ContextAccess,
  assetId: number,
  now: number,
): Promise<Releases.AssetDownload> {
  const { context } = access;
  const write = await readerMayWrite(access);
  const { asset, draft } = assetOf(access, assetId);
  if (asset.state !== "uploaded" || (draft && !write)) return notFound("Asset");
  context.storage.transactionSync(() =>
    ReleasesSql.updateAsset(context.sql, assetId, { downloaded: true }, now),
  );
  return {
    key: assetKey(asset.repoId, asset.assetId),
    name: asset.name,
    contentType: asset.contentType,
    bytes: asset.bytes,
  };
}

export {
  ALREADY_EXISTS,
  BAD_TARGET,
  listReleases,
  getRelease,
  releasesOfTags,
  createRelease,
  updateRelease,
  deleteRelease,
  listAssets,
  getAsset,
  updateAsset,
  deleteAsset,
  reserveAsset,
  abortAsset,
  completeAsset,
  downloadAsset,
  readerMayWrite,
};
