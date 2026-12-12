// githost's own code is TypeScript, never JavaScript (the owner's rule): scripts, tests, gates and
// tools as much as the application. Node runs .ts directly and packages are modules by default, so
// no file needs .js, .mjs or .cjs, and none needs .mts or .cts either. scripts/gate.ts runs
// `checkSources` first, beside the machine-paths check (scripts/paths.ts).
//
// ALLOWED lists the files still being converted, each with the step that converts it; it shrinks
// to empty as they land. It is never a place for a new file, and never holds a .mts or .cts.
import { execFileSync } from "node:child_process";

/** What a refused file looks like: JavaScript, or TypeScript with a module-kind prefix. */
export const REFUSED = /\.(?:js|mjs|cjs|jsx|mts|cts)$/;

/** Files still being converted: path → the step that converts it. */
export const ALLOWED: ReadonlyMap<string, string> = new Map([
  ["apps/web/astro.config.mjs", "converting in step 3"],
  ["apps/web/test/bookmark.test.mjs", "converting in step 3"],
  ["apps/web/test/contrast.test.mjs", "converting in step 3"],
  ["apps/web/test/feed.test.mjs", "converting in step 3"],
  ["apps/web/test/format.test.mjs", "converting in step 3"],
  ["apps/web/test/joblog.test.mjs", "converting in step 3"],
  ["apps/web/test/mock/api.js", "converting in step 3"],
  ["apps/web/test/mock/collab.js", "converting in step 3"],
  ["apps/web/test/no-capture.test.mjs", "converting in step 3"],
  ["apps/web/test/propose.test.mjs", "converting in step 3"],
  ["apps/web/test/routes.test.mjs", "converting in step 3"],
  ["apps/web/test/ui.test.mjs", "converting in step 3"],
  ["tests/api/acceptance.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/agents.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/audit.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/budget.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/ci.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/code-budget.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/collab-audit.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/collab.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/conversation.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/delegation.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/fake-runner.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/forks-gc.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/forks.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/graphql.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/hookserver.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/limits.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/overlap.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/plans.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/protection.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/provenance.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/pulls-engine.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/queue.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/record.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/releases.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/repack-cap.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/retire.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/run.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/tokens.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/unthrottle.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/v3.mjs", "converting in step 2 (tests/api)"],
  ["tests/api/witnessed.mjs", "converting in step 2 (tests/api)"],
  ["tests/battery/run.mjs", "converting in step 3"],
  ["tests/billing/run.mjs", "converting in step 3"],
  ["tests/gh/cmd-api.mjs", "converting in step 3"],
  ["tests/gh/cmd-issue.mjs", "converting in step 3"],
  ["tests/gh/cmd-pr.mjs", "converting in step 3"],
  ["tests/gh/cmd-repo.mjs", "converting in step 3"],
  ["tests/gh/cmd-run.mjs", "converting in step 3"],
  ["tests/gh/fetch-gh.mjs", "converting in step 3"],
  ["tests/gh/run.mjs", "converting in step 3"],
  ["tests/selfhost/run.mjs", "converting in step 3"],
  ["tests/serve/run.mjs", "converting in step 3"],
  ["tests/signin/mock-idp.mjs", "converting in step 3"],
  ["tests/signin/run.mjs", "converting in step 3"],
  ["tests/ui/rule.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/ui/run.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/ui/selftest.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/ui/shoot.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/upgrade/exercise.mjs", "converting in step 3"],
  ["tests/upgrade/export-check.mjs", "converting in step 3"],
  ["tests/upgrade/run.mjs", "converting in step 3"],
  ["tests/upgrade/schema.mjs", "converting in step 3"],
  ["tests/upgrade/seed.mjs", "converting in step 3"],
  ["tests/upgrade/snapshot.mjs", "converting in step 3"],
  ["tests/web/budget.mjs", "converting in step 3"],
  ["tests/web/run.mjs", "converting in step 3"],
]);

/** Why `path` may not be tracked, or null: refused by its extension and not being converted. */
export function sourceRefusal(path: string, allowed: ReadonlyMap<string, string> = ALLOWED): string | null {
  if (!REFUSED.test(path) || path.split("/").includes("node_modules")) return null;
  if (/\.(?:mts|cts)$/.test(path)) return "a .mts or .cts: plain .ts only";
  return allowed.has(path) ? null : "JavaScript: write it in TypeScript (.ts)";
}

/**
 * Every tracked file at `root` that must be TypeScript and isn't, and every ALLOWED entry that is
 * no longer tracked (converted: take it off the list): `path: why`. Empty: clean.
 */
export function checkSources(root: string, allowed: ReadonlyMap<string, string> = ALLOWED): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0").filter(Boolean);
  const out: string[] = [];
  for (const p of tracked) {
    const why = sourceRefusal(p, allowed);
    if (why) out.push(`${p}: ${why}`);
  }
  const have = new Set(tracked);
  for (const p of allowed.keys()) if (!have.has(p)) out.push(`${p}: converted, so off scripts/sources.ts's ALLOWED`);
  return out;
}
