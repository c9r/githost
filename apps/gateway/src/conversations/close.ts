// "Closes #n" for issue files (docs/api/record.md "Numbers for issue files"): a push to the default
// branch whose commits, or the pull request it merged, name with a closing keyword a number that a
// numbered issue file holds. The push's consumer (pulls/consumer.ts commitRefs) learns those numbers
// from the database's own closing pass and sends them on as one CLOSE_FILES envelope; each
// envelope closes one branch's files in one commit as whoever pushed or merged, and sends the rest
// (another branch's) on. Repo DO 1, engine 1, commit 1; a file changed meanwhile is read again
// once; the rest one queue send: ≤ 7 subrequests, whatever the number of issues.
import { codeEngine } from "../code/engine";
import type { Env } from "../env";
import { repoStub } from "../env";
import type { Actor } from "../repo";
import { frontFirst, withFront } from "./shape";

export const CLOSE_FILES = "collab.close_files";

/** The envelope's payload: the numbers to close, and what closed them. */
export type CloseFiles = {
  numbers: number[];
  /** The pull request whose merge closes them; null for a commit pushed straight to the branch. */
  pull: number | null;
  /** The commit that reached the default branch (the merge, or the pushed tip). */
  commit: string;
};

/** Issue files one envelope closes, at most (the closing references one text yields, MAX_REFS). */
export const CLOSE_BATCH = 20;

const enc = new TextEncoder();

/**
 * Close the issue files `job` names on one branch, as `actor`. Answers the numbers left for
 * another envelope (another branch's files), or [] when none are.
 */
export async function closeFiles(
  env: Env,
  full: string,
  actor: Actor,
  job: CloseFiles,
): Promise<number[]> {
  const stub = repoStub(env, full);
  for (let tries = 0; tries < 2; tries++) {
    const t = await stub.closeTargets(job.numbers.slice(0, CLOSE_BATCH));
    if (t === null || t.files.length === 0) return t?.rest ?? [];
    const res = await codeEngine(env, t.key, "blobs", t.packs, {
      commit: t.tip,
      paths: t.files.map((f) => f.path),
    });
    if (!res.ok) throw new Error(`engine blobs: ${res.status}`);
    const v: unknown = await res.json();
    const read: unknown[] =
      typeof v === "object" &&
      v !== null &&
      "files" in v &&
      Array.isArray(v.files)
        ? (v.files as unknown[])
        : [];
    const closing = t.files.flatMap((f, i) => {
      const o: unknown = read[i];
      if (typeof o !== "object" || o === null) return [];
      const text = "text" in o && typeof o.text === "string" ? o.text : null;
      const oid = "oid" in o && typeof o.oid === "string" ? o.oid : null;
      if (text === null || oid === null) return [];
      if (frontFirst(text, f.column) === f.closed) return [];
      return [{ ...f, text: withFront(text, { [f.column]: f.closed }), oid }];
    });
    if (closing.length === 0) return t.rest;
    const by =
      job.pull !== null ? `#${job.pull}` : `commit ${job.commit.slice(0, 12)}`;
    const head =
      closing.length === 1
        ? `Close ${closing[0]?.title ?? "an issue"}`
        : `Close ${closing.length} issues`;
    const r = await stub.conversationCommit(actor, {
      ref: t.ref,
      expect: t.tip,
      edits: closing.map((f) => ({
        path: f.path,
        content: enc.encode(f.text),
        base: f.oid,
      })),
      message: `${head}\n\nClosed by ${by}.\n${closing.map((f) => `\n- ${f.path}`).join("")}\n`,
    });
    if ("ok" in r) return t.rest;
    // The branch moved under us: read the files again at its new tip, once.
    if (r.conflict === undefined) {
      console.error(`closing issue files in ${full}: ${r.error}`);
      return t.rest;
    }
  }
  console.error(`closing issue files in ${full}: the branch keeps moving`);
  return [];
}
