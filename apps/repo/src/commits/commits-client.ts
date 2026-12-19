// The commits aspect's typed client (backend-client): POST /commits, one call to `r<repoId>`, on
// issues-client.ts's callRepo. Contents travel as base64, so any bytes do.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Commits from "./commits.ts";

/** One edit as the client sends it: new content (null deletes the file), and the blob last read. */
interface CommitFileEdit {
  readonly path: string;
  readonly content: Uint8Array | string | null;
  readonly base?: Repo.Oid | null | undefined;
  readonly mode?: number | undefined;
  /** Instead of content (then null): a file uploaded before the commit, by its id (uploadFile). */
  readonly staged?: string | undefined;
}

/** POST /commits's request, as the client takes it. */
interface CommitFiles {
  /** Absent: HEAD's branch. */
  readonly branch?: string | undefined;
  readonly expect?: Repo.Oid | null | undefined;
  readonly from?: string | undefined;
  readonly message?: string | undefined;
  readonly edits: readonly CommitFileEdit[];
}

const toBase64 = (b: Uint8Array): string => {
  let s = "";
  for (const byte of b) s += String.fromCharCode(byte);
  return btoa(s);
};

/**
 * `POST /commits`: the edits as one commit by the caller. A refusal is thrown as its HttpError: 409
 * a stale tip or a file changed since its base, 404 no such branch, 422, 403.
 */
async function commitFiles(
  access: CollabAccess,
  repoId: number,
  req: CommitFiles,
): Promise<Commits.Committed> {
  const body = {
    ...(req.branch !== undefined ? { branch: req.branch } : {}),
    ...(req.expect !== undefined ? { expect: req.expect } : {}),
    ...(req.from !== undefined ? { from: req.from } : {}),
    ...(req.message !== undefined ? { message: req.message } : {}),
    edits: req.edits.map((e) => ({
      path: e.path,
      ...(e.staged !== undefined
        ? { staged: e.staged }
        : e.content === null
          ? { delete: true }
          : typeof e.content === "string"
            ? { content: e.content }
            : { contentBase64: toBase64(e.content) }),
      ...(e.base !== undefined ? { base: e.base } : {}),
      ...(e.mode !== undefined ? { mode: e.mode } : {}),
    })),
  };
  return (
    await callRepo(access, repoId, "POST", "/commits", body)
  ).json<Commits.Committed>();
}

/**
 * `POST /commits/file`: one text file saved from an editor, merged with what landed since `base`, or
 * handed back unsaved with both edits (Commits.Saved). Other refusals are thrown as HttpErrors: 409
 * `exists` a rename onto another file, 404 no such branch, 422, 403.
 */
async function saveFile(
  access: CollabAccess,
  repoId: number,
  save: Commits.Save,
): Promise<Commits.Saved> {
  const { content, ...rest } = save;
  return (
    await callRepo(access, repoId, "POST", "/commits/file", {
      ...rest,
      contentBase64: toBase64(content),
    })
  ).json<Commits.Saved>();
}

export type { CommitFileEdit, CommitFiles };
export { commitFiles, saveFile };
