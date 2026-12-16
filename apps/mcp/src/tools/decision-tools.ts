// What's left of the decision tools: a decision file's page and the wait for the record to read a
// new one, kept only for `correct_assumption` (assumption-tool.ts), which still writes its answer
// as a decision file. The tools that asked, showed and answered decisions are gone: asking and
// correcting happen in issues, comments, @-mentions and agents' statuses. This file goes with
// `correct_assumption`.
import { decisionSlug } from "@githost/lib/record-page";
import * as RecordClient from "@githost/repo/record-client";
import { collab, type Resolved } from "./collab-kit.ts";
import type { ToolContext } from "./tool.ts";

/** A path as URL segments, each encoded. */
const segments = (p: string): string =>
  p.split("/").map(encodeURIComponent).join("/");

/** The decision's page. */
const decisionPage = (
  ctx: ToolContext,
  names: Resolved,
  path: string,
): string =>
  ctx.links +
  "/" +
  names.repo.owner +
  "/" +
  names.repo.name +
  "/decisions/" +
  segments(decisionSlug(path));

/** The record read back after an answer is committed, at most, and the waits before each. */
const RECORD_READS = 3;
const RECORD_WAITS_MS: readonly number[] = [1_500, 2_000, 3_000];

/**
 * Wait for the record to read an answer just committed, so whoever gave it finds it when they read
 * it back. The record reads a commit on its next pass, a second or two after it
 * (RecordOps.refsMoved), and then knows who was told: the answer's `after`. At most RECORD_READS
 * reads; true once the record holds the committed blob and its answer.
 */
async function untilRecorded(
  ctx: ToolContext,
  names: Resolved,
  path: string,
  blob: string | undefined,
): Promise<boolean> {
  if (blob === undefined) return false;
  for (const ms of RECORD_WAITS_MS.slice(0, RECORD_READS)) {
    await new Promise<void>((done) => setTimeout(done, ms));
    try {
      const c = await ctx.call("repo", (token) =>
        RecordClient.readRecordFile(collab(ctx, token), names.repo.id, path),
      );
      if (c.file.oid === blob && c.after !== null) return true;
    } catch {
      // A read that fails is one try: the answer is committed either way.
    }
  }
  return false;
}

export { decisionPage, untilRecorded };
