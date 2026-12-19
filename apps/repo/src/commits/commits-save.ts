// POST /commits/file: one text file saved from an editor, as one commit by the caller, where someone
// else may have changed the file while it was open. The editor sends the blob it opened (`base`):
// - the file is still that blob: the commit lands;
// - it changed, in other lines: the two edits are merged (the engine's merge3, as `git merge-file`
//   merges) and the merge lands;
// - it changed in the same lines, was deleted, or isn't text now: nothing is written, and the answer
//   holds what the editor reopens on, so neither person's text is lost.
// The wiki's savePage is this on the wiki's branch, once it has found the page's file.
//
// Subrequests, a fixed bound: the read of a renamed file 1, then two rounds of commitFiles (≤12,
// COMMIT_CALLS), a read of the file now 1 and the merge 1: ≤29. Two rounds and never a third: a
// file that moves again in between answers unsaved, merged as far as it goes.
import type { CodeActions, CodeGranted } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import { readableFor } from "../packs/readable-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as CommitsOps from "./commits-ops.ts";
import type * as Commits from "./commits.ts";

const OID = /^[0-9a-f]{40}$/;
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/** The file now: its blob and mode, and its text where it is text. */
interface Now {
  readonly blob: Repo.Oid;
  readonly mode: number;
  readonly content: string | null;
}

/** The commit a save reads the file at: its branch's tip, or where its new branch starts. */
function readAt(
  context: Repo.Context,
  req: Commits.Save,
): Repo.Oid | undefined {
  const from = req.from ?? req.branch;
  if (req.from !== undefined && OID.test(from)) return from;
  return RefsSql.select(context.sql, "refs/heads/" + from)?.oid;
}

/** The file at `path` in `commit`, or null where there's none. One call. */
async function fileNow(
  context: Repo.Context,
  grant: CodeGranted,
  commit: Repo.Oid,
  path: string,
): Promise<Now | null> {
  const r = await context.ports.engine.code<{
    readonly type: string;
    readonly oid: string;
    readonly mode: string;
    readonly content?: string | undefined;
  }>(grant, "contents", { commit, path });
  if (!r.ok) {
    if (r.status === 404) return null;
    return refuse(503, "unavailable", "engine: " + r.message);
  }
  if (r.value.type !== "file") return null;
  let content: string | null = null;
  if (r.value.content !== undefined)
    try {
      content = text.decode(fromBase64(r.value.content));
    } catch {
      // Not text now: there's nothing to merge with, and the answer says so.
    }
  return {
    blob: r.value.oid,
    mode: Number.parseInt(r.value.mode, 8) === 0o100755 ? 0o100755 : 0o100644,
    content,
  };
}

type Merge =
  | { readonly merged: Uint8Array<ArrayBuffer> }
  | { readonly draft: string; readonly passages: readonly Commits.Passage[] };

/**
 * The engine's three-way merge (merge3.rs) of the caller's bytes with the file now. `base` is from
 * the client, so it's listed for the engine's read-by-id check: a blob this repository doesn't
 * reach is never read back (`readable`, taken with `grant`). One call.
 */
async function merge3(
  context: Repo.Context,
  grant: CodeGranted,
  readable: ReturnType<typeof readableFor> | undefined,
  base: Repo.Oid | null,
  theirs: Repo.Oid,
  ours: Uint8Array,
): Promise<Merge> {
  const r = await context.ports.engine.code<CodeActions["merge3"]["answer"]>(
    grant,
    "merge3",
    {
      base,
      theirs,
      ours: toBase64(ours),
      ...(readable === undefined ? {} : { readable }),
    },
  );
  if (!r.ok) {
    if (r.status === 404)
      return refuse(409, "changed", "base: not a blob of this repository");
    if (r.status === 413)
      return refuse(
        422,
        "validation",
        "the file is over 1 MiB now: merge it with git",
      );
    return refuse(503, "unavailable", "engine: " + r.message);
  }
  const v = r.value;
  if ("merged" in v) return { merged: fromBase64(v.merged) };
  return { draft: text.decode(fromBase64(v.draft)), passages: v.passages };
}

/** Whether commitFiles refused because a file isn't as the caller read it. */
const moved = (e: unknown): boolean =>
  e instanceof HttpError &&
  e.status === 409 &&
  (e.type === "changed" || e.type === "gone");

/** One file saved, merged with what landed since it was opened, or handed back (above). */
async function saveFile(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  req: Commits.Save,
): Promise<Commits.Saved> {
  const { context } = access;
  const { path } = req;
  const was = req.was ?? path;
  const renames = was !== path;
  // Each look takes a grant of its own: the commit that got in the way brought a pack no earlier
  // grant lists. The check of `base` is taken with it, with no await between, so no repack comes
  // between the two lists.
  const look = async (base: Repo.Oid | null) => {
    const at = readAt(context, req);
    const readable = base === null ? undefined : readableFor(context, [base]);
    const grant = await codeGrant(context, answer.subject.accountId);
    const now =
      at === undefined ? null : await fileNow(context, grant, at, was);
    return { now, grant, readable };
  };
  const unsaved = (
    reason: "changed" | "gone" | "binary",
    now: Now | null,
    draft: string,
    passages: readonly Commits.Passage[],
  ): Commits.Saved => ({
    saved: false,
    path,
    reason,
    current:
      now === null || now.content === null
        ? null
        : { blob: now.blob, content: now.content },
    draft,
    passages,
  });

  let base = req.base;
  let bytes = req.content;
  let merged = false;
  // A renamed file is read first: it's a new file to git, and keeps its mode only if it's given.
  let seen = renames ? await look(base) : undefined;
  for (let round = 0; ; round++) {
    if (seen === undefined || seen.now?.blob === base) {
      try {
        const done = await CommitsOps.commitFiles(access, answer, {
          branch: req.branch,
          ...(req.from !== undefined ? { from: req.from } : {}),
          message: req.message,
          edits: renames
            ? [
                { path, content: bytes, base: null, mode: seen?.now?.mode },
                { path: was, content: null, base },
              ]
            : [{ path, content: bytes, base }],
        });
        const blob = done.blobs[path];
        if (blob === undefined) throw new Error("commit answered no blob");
        return { saved: true, path, commit: done.commit, blob, merged };
      } catch (error) {
        if (!moved(error)) throw error;
      }
      seen = await look(base);
      // The file is as it was read, so what's in the way is a file at the new path.
      if (renames && seen.now?.blob === base)
        return refuse(409, "exists", "there's already a file at " + path);
    }
    const { now, grant, readable } = seen;
    const ours = text.decode(bytes);
    if (now === null) return unsaved("gone", null, ours, []);
    if (now.content === null) return unsaved("binary", now, ours, []);
    const m = await merge3(context, grant, readable, base, now.blob, bytes);
    if ("passages" in m) return unsaved("changed", now, m.draft, m.passages);
    if (round === 1) return unsaved("changed", now, text.decode(m.merged), []);
    base = now.blob;
    bytes = m.merged;
    merged = true;
    // The merge is over the file as just seen: commit it there, and look again only if that fails.
  }
}

// Uint8Array.fromBase64 and toBase64 are in workerd, but not yet in the lib this package types
// against (es2024): these until it moves to esnext.
const fromBase64 = (b64: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export { saveFile };
