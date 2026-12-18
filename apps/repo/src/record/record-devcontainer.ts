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
  type DevcontainerStart,
} from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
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

export { devcontainer };
