// An owner's deleted repositories, as Settings › Repositories (a person's own) and an org's
// Settings › Repositories (its owners') list and restore them. The directory holds them in their
// restore window, newest deletion first; these names are hidden everywhere else, so the pages show
// them only to the owner or an org's owners. Restoring, and deleting for good, are the repository's
// own (RepoClient.restore and purge, with the viewer's seal), which check again who may.
//
// Bounds, in subrequests: deletedOf 1 (the directory); restoreRepository 1 and purgeRepository 1
// (the Repo object).

import { deletedRepos, type DeletedCursor } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as RepoClient from "@githost/repo/repo-client";
import type { Services } from "../services/request";

/** Deleted repositories a page lists. */
export const DELETED_PAGE = 50;

/** A page key: the deletion's time and the repository's id, `<at>.<id>`. */
export const deletedKey = (k: string): boolean =>
  /^\d{1,16}\.\d{1,16}$/.test(k);

/** One deleted repository as the list shows it. */
export interface DeletedRow {
  readonly id: number;
  readonly name: string;
  readonly deletedAt: number;
  /** Who deleted it, by login; null with no deleter (a retirement, or before it was kept). */
  readonly deletedBy: string | null;
  /** When it's purged, and can't be restored any more. */
  readonly until: number;
}

const keyOf = (c: DeletedCursor): string => `${c.at}.${c.id}`;
const cursorOf = (k: string): DeletedCursor => {
  const [at, id] = k.split(".");
  return { at: Number(at), id: Number(id) };
};

/** A page of `ownerId`'s deleted repositories after the key `after` (null: the newest). */
export async function deletedOf(
  s: Services,
  ownerId: number,
  after: string | null,
): Promise<{ items: DeletedRow[]; next: string | null }> {
  s.budget.spend("directory deleted repos");
  const page = await deletedRepos(
    await s.directory(),
    ownerId,
    after === null ? undefined : cursorOf(after),
    DELETED_PAGE,
  );
  return {
    items: page.items.map((r) => ({
      id: r.id,
      name: r.name,
      deletedAt: r.deletedAt,
      deletedBy: r.deletedByLogin,
      until: r.deletedAt + RESTORE_WINDOW_MS,
    })),
    next: page.next === undefined ? null : keyOf(page.next),
  };
}

/**
 * Restores the deleted repository `repoId`, answering its name. The Repo object decides who may
 * (an admin of it) and answers 404 once it's purged, 409 while its delete is still settling, and 403
 * when the payer's plan has no room.
 */
export async function restoreRepository(
  s: Services,
  repoId: number,
): Promise<string> {
  const e = await s.env();
  const val = await s.withSeal((on) => {
    s.budget.spend("repo restore");
    return RepoClient.restore(
      { RepoDomain: e.RepoDomain, token: on ?? undefined },
      repoId,
    );
  });
  return val.name;
}

/**
 * Deletes the deleted repository `repoId` for good. The Repo object decides who may: its owner, or
 * an owner of its organization, signed in (403 `sign-in-required` for a session a token opened,
 * `forbidden` for an administrator who isn't an owner), 409 once it's been restored, 404 once it's gone.
 */
export async function purgeRepository(
  s: Services,
  repoId: number,
  /** The name confirmed: the Repo object refuses it (409) when `repoId` is named otherwise. */
  name: string,
): Promise<void> {
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("repo purge");
    return RepoClient.purge(
      { RepoDomain: e.RepoDomain, token: on ?? undefined },
      repoId,
      name,
    );
  });
}

/** Why a delete for good was refused, in words. */
function purgeRefused(e: HttpError, owner: string): string {
  // The Repo object answers 404 both for one that's gone and for a caller it gives no reach.
  if (e.status === 404)
    return "githost couldn't find it to delete: it may be gone for good already. If it's still listed, nothing was deleted.";
  if (e.status === 409)
    return "It wasn't deleted: it was restored meanwhile, or this page was out of date. Look at the list again.";
  if (e.status === 403 && e.type === "sign-in-required")
    return "Only someone signed in to githost can delete a repository for good, not a token or an agent.";
  if (e.status === 403)
    return `Only ${owner}'s owners can delete its repositories for good.`;
  return `That didn't work: ${e.message}.`;
}

/**
 * A Restore… post on `here` (a deleted list): where to send the browser. Restored, the list again,
 * its flash linking to the repository (`restored`, its `owner/name`); refused, the reason in words.
 */
export async function restorePost(
  s: Services,
  owner: string,
  here: string,
  form: FormData,
): Promise<string> {
  const id = Number(form.get("id") ?? "");
  const to = (q: Record<string, string>): string =>
    `${here}?${new URLSearchParams(q)}`;
  if (!Number.isSafeInteger(id) || id <= 0) return here;
  if (form.get("action") === "purge") {
    const field = (key: string): string => {
      const v = form.get(key);
      return typeof v === "string" ? v : "";
    };
    const name = field("name");
    const full = `${owner}/${name}`;
    // As a delete is: the name typed, for what nothing brings back.
    const typed = field("verify").trim();
    // Kept in the address, so the field shows what was typed beside what's wrong with it. It's a
    // repository's name, mistyped, and only this owner reaches the page.
    if (name === "" || typed !== full)
      return `${to({ confirm: "purge", id: String(id), typed: typed.slice(0, 200) })}#purge`;
    try {
      await purgeRepository(s, id, name);
      return to({ purged: full });
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return to({ failed: purgeRefused(e, owner) });
    }
  }
  if (form.get("action") !== "restore") return here;
  try {
    const name = await restoreRepository(s, id);
    return to({ restored: `${owner}/${name}` });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    // Still settling is an expected state, not a failure: the page says it as attention. The
    // Directory lists a repository once it's marked, before its Repo has drained, so the list
    // can't tell a settling one apart.
    if (e.status === 409) return to({ settling: "1" });
    const why =
      e.status === 404
        ? "githost couldn't find it to restore: its 90 days may be over. If it's still listed, nothing changed."
        : `That didn't work: ${e.message}.`;
    return to({ failed: why });
  }
}
