// The gaps table (src/lib/gaps.ts) is the gaps the source uses, and only shrinks: every gap() call
// names an entry, every entry is used, and the entries stay within CEILING, which a change may
// shorten but never lengthen.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GAPS } from "../src/lib/gaps.ts";

/** The gaps when the table began (2026-12-14). Remove an id here when its gap closes. */
const CEILING: readonly string[] = [
  "repo-inside",
  "repo-record",
  "plan-warnings",
  "commit-checks",
  "watches",
  "tag-releases",
  // web-collab's, raised with platform-lead (2026-12-14).
  "pull-revision",
  "pull-queue",
  "recent-pushes",
  "issue-files",
  "assignable",
  // main's branch restore, which came with the sync from main; raised with platform-lead (2026-12-15).
  "kept-tips",
  // main's reach line, which came with the sync from main (2026-12-15).
  "comment-reach",
  // web-collab's, approved by platform-lead (2026-12-15).
  "decision-pusher",
  // Added with platform-lead's approval (2026-12-14), for web-home's pages.
  "issue-search-body",
  "issue-search-reach",
  "org-description",
  "feed-payloads",
  "feed-depth",
  "code-search",
  "search-ranking",
  "pull-checks",
  "cross-repo-titles",
  "milestone-search",
  "pull-suggestions",
  "pending-comments",
  "queue-pulls",
  "ci-log-download",
  "ci-run-actor",
  "ci-run-count",
  "ci-live",
  // web-account's, approved by platform-lead (2026-12-15).
  "agent-activity",
  "members-by-login",
  "invitation-agent-owner",
  "repo-people",
  "token-repo-check",
  "repo-row-facts",
  // plat-web's, for design-head's dates on the commit page; asked of platform-lead (2026-12-15).
  "commit-push-ref",
  "watch-purge",
  "deleted-by",
  "agent-repos",
  "viewer-people",
  // plat-web's call on /11 (2026-12-15): until the home filters an agent's activity by kind.
  "agent-acts",
  // web-collab's, with platform-lead's OK (2026-12-15): until collab-port's commentsTotal.
  "issue-comment-total",
];

const SRC = join(import.meta.dirname, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|astro)$/.test(e.name) ? [p] : [];
  });
}

function used(): Set<string> {
  const ids = new Set<string>();
  for (const f of sources(SRC)) {
    if (f.endsWith(join("lib", "gaps.ts"))) continue;
    for (const m of readFileSync(f, "utf8").matchAll(
      /\bgap(?:<[^"]*?>)?\(\s*"([^"]+)"/g,
    ))
      ids.add(m[1]!);
  }
  return ids;
}

void test("the gaps table is the gaps the source uses", () => {
  const listed = new Set(Object.keys(GAPS));
  const use = used();
  assert.deepEqual(
    {
      usedButUnlisted: [...use].filter((g) => !listed.has(g)),
      listedButUnused: [...listed].filter((g) => !use.has(g)),
    },
    { usedButUnlisted: [], listedButUnused: [] },
  );
});

void test("the gaps table only shrinks", () => {
  const past = Object.keys(GAPS).filter((g) => !CEILING.includes(g));
  assert.deepEqual(past, []);
});
