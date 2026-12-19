// A repository's devcontainer.json, for a codespace's start (lib's devcontainer.ts): where Codespaces looks,
// at the default branch's tip, read as the starter may read it, and what a start takes from it. auth asks
// as it prepares an agent's start whose goal is here; the Codespaces REST create may ask too.
//
// Read only at a start, never per wake: a change applies at the next start, as GitHub applies one at the
// next rebuild (program projects/platform/notebooks/codespaces.md, "devcontainer.json").
//
// Subrequests: the engine's blobs for DEVCONTAINER_PATHS (1); only when neither is there, the
// `.devcontainer` folder's tree (1) and the first named one's blob (1). At most 3, whatever the
// repository holds.
import type { CodeActions } from "@githost/engine/contract";
import {
  DEVCONTAINER_FOLDER,
  DEVCONTAINER_PATHS,
  devcontainerStart,
  isDevcontainerPath,
  namedPathOf,
  withheld,
  type DevcontainerStart,
} from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import { canNow } from "../repo/can.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";

/** The most entries of `.devcontainer/` looked through for a named config: a folder of a few configs. */
const FOLDER_MAX = 200;

const unavailable = (message: string): HttpError =>
  new HttpError({
    status: 503,
    type: "unavailable",
    message: "engine: " + message,
  });

/** Each path's blob at `commit`: absent (null), or there with its text (null when too large to read). */
async function blobsAt(
  access: Repo.ContextAccess,
  forId: number | null,
  commit: string,
  paths: readonly string[],
): Promise<readonly ({ readonly text: string | null } | null)[]> {
  const { context } = access;
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, forId),
    "blobs",
    { commit, paths: [...paths] },
  );
  if (!r.ok) throw unavailable(r.message);
  return paths.map((_, i) => {
    const file = r.value.files[i];
    return file === undefined || file.oid === null
      ? null
      : { text: file.text ?? null };
  });
}

/** The paths under `.devcontainer/`, two folders deep at most; none when there's no such folder. */
async function folderAt(
  access: Repo.ContextAccess,
  forId: number | null,
  commit: string,
): Promise<readonly string[]> {
  const { context } = access;
  const r = await context.ports.engine.code<
    Omit<CodeActions["tree"]["answer"], "ref">
  >(await codeGrant(context, forId), "tree", {
    commit,
    path: DEVCONTAINER_FOLDER,
    recursive: true,
    limit: FOLDER_MAX,
  });
  if (!r.ok) {
    if (r.status === 404) return [];
    throw unavailable(r.message);
  }
  return r.value.entries.filter((e) => e.type === "blob").map((e) => e.path);
}

/**
 * GET /record/devcontainer?path=: what a codespace's start takes from the repository's devcontainer.json,
 * at the default branch's tip; null when it has none (or no commits). `path` names one, as `gh codespace
 * create --devcontainer-path` does: 422 when it isn't where Codespaces looks, or isn't there.
 */
async function devcontainer(
  access: Repo.ContextAccess,
  forId: number | null,
  asked: string | null,
): Promise<DevcontainerStart | null> {
  const { context } = access;
  if (asked !== null && !isDevcontainerPath(asked))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "path: .devcontainer/devcontainer.json, .devcontainer.json, or .devcontainer/<name>/devcontainer.json",
    });
  const commit = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  if (commit === undefined) return null;
  if (asked !== null) {
    const [file] = await blobsAt(access, forId, commit, [asked]);
    if (file === null || file === undefined)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "there's no " + asked + " on " + context.entity.defaultBranch,
      });
    return devcontainerStart(asked, commit, file.text);
  }
  const found = await blobsAt(access, forId, commit, DEVCONTAINER_PATHS);
  for (const [i, path] of DEVCONTAINER_PATHS.entries()) {
    const file = found[i];
    if (file !== null && file !== undefined)
      return devcontainerStart(path, commit, file.text);
  }
  const named = namedPathOf(await folderAt(access, forId, commit));
  if (named === undefined) return null;
  const [file] = await blobsAt(access, forId, commit, [named]);
  return file === null || file === undefined
    ? null
    : devcontainerStart(named, commit, file.text);
}

/**
 * The same for the agent that starts, which must be able to read the repository itself (contents:read,
 * 1; the starter's own read is the route's): what the starter can read is no reason to hand it over.
 *
 * Applied only where the agent's owner owns the repository and it isn't a fork; anywhere else it's withheld, with a note
 * (lib's withheld). The file's commands run as the agent before it has read anything, and its login
 * reaches the rest of its owner's work. That someone may write here doesn't show they trust it: an
 * owner gives a role on their repository to anyone, with nothing for them to accept, so a stranger
 * could give it to have their commands run. A fork's files are its parent's, whoever made the fork, and
 * telling a fork of the owner's own repository apart would take asking the parent whose it is.
 *
 * What it rests on: whoever can write the default branch of the owner's own repository has their commands
 * run as the agent, as on Codespaces; and nobody can hand someone a repository today. A transfer, when there
 * is one, has to need the new owner's acceptance, or a stranger could hand one over with such a file in it.
 */
async function devcontainerFor(
  access: Repo.ContextAccess,
  forId: number | null,
  agent: Repo.Actor,
  asked: string | null,
): Promise<DevcontainerStart | null> {
  if (agent.accountId !== forId) await canNow(access, agent, "contents:read");
  const start = await devcontainer(access, forId, asked);
  if (start === null) return null;
  const { ownerId, parentId } = access.context.entity;
  if (agent.ownerId !== ownerId) return withheld(start, "other");
  return parentId === null ? start : withheld(start, "fork");
}

export { devcontainer, devcontainerFor };
