// Test switches stay out of shipped code (program projects/architecture/workarounds.md, item 4). A
// switch that only tests set (a fake clock, a relaxed SSRF guard, loopback allowed) ships in the
// production Worker beside real settings, and a misset var there turns a guard off or every alarm
// into a poll. Tests get time and outbound targets from the Vitest pool (fake timers,
// runDurableObjectAlarm, outboundService), never from a switch the app reads.
//
// Shipped is each app's src/ and its wrangler configs. What shipped code may not name: DEV_*,
// *_PRIVATE_TARGETS, *_ALLOW_LOOPBACK, except a documented operator setting (OPERATOR_SETTINGS,
// each with the doc that tells operators what it does). The test switches that remain today are
// listed in REMAINING, by file, while their checks move to the pool.
//
// And no test turns an operator setting on: the serve runs production's configuration, so a test
// that needs a private target answers for a public one in the pool instead. The tests that still
// do are listed in TESTS_REMAINING.
//
// Both lists may only shrink: a use that isn't listed fails, and so does a listed one that's gone,
// so the entry is removed with its use. The gate's paths suite runs this (switches.test.ts, "the
// tree is clean").
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A name only a test would set. */
export const SWITCH =
  /\b(?:DEV_[A-Z0-9_]+|[A-Z0-9_]+_PRIVATE_TARGETS|[A-Z0-9_]+_ALLOW_LOOPBACK)\b/g;

/** Whether `path` ships: an app's source (not its tests), or its wrangler config. */
export function ships(path: string): boolean {
  return (
    /^apps\/[^/]+\/src\//.test(path) ||
    /^apps\/[^/]+\/wrangler[^/]*\.jsonc?$/.test(path)
  );
}

/**
 * Operator settings that match the pattern but are real configuration, each with the doc that
 * tells operators what it does: allowed in shipped code, never turned on by a test.
 */
export const OPERATOR_SETTINGS: Readonly<Record<string, string>> = {
  // An internal CI server as a webhook target; off by default, and the doc says who may turn it on.
  WEBHOOK_PRIVATE_TARGETS: "docs/selfhost/deploy.md",
};

/** Whether `path` is a test's or a tool's: what may not turn an operator setting on. */
export function testSide(path: string): boolean {
  return (
    !path.startsWith("tests/paths/switches") &&
    (/^(?:tests|scripts)\//.test(path) ||
      /^apps\/[^/]+\/(?:test|scripts)\//.test(path) ||
      /^apps\/[^/]+\/vitest\.config\.[a-z]+$/.test(path))
  );
}

/**
 * Tests and tools that still turn an operator setting on, by file, while their checks move to the
 * pool (workarounds.md item 4, plat-actors). Remove an entry with its use; never add one.
 */
export const TESTS_REMAINING: Readonly<Record<string, readonly string[]>> = {
  "apps/gateway/test/events.test.ts": ["WEBHOOK_PRIVATE_TARGETS"],
  "scripts/serve.ts": ["WEBHOOK_PRIVATE_TARGETS"],
  "tests/api/run.ts": ["WEBHOOK_PRIVATE_TARGETS"],
};

/**
 * The switches shipped code still reads, by file, while each one's checks move to the pool
 * (workarounds.md item 4, plat-actors). Remove an entry with its switch; never add one.
 */
export const REMAINING: Readonly<Record<string, readonly string[]>> = {
  "apps/gateway/src/devclock.ts": ["DEV_ALARM_POLL_MS", "DEV_CLOCK"],
  "apps/gateway/src/env.ts": [
    "DEV_CLOCK",
    "IMAGE_PROXY_PRIVATE_TARGETS",
    "OAUTH_CIMD_ALLOW_LOOPBACK",
  ],
  "apps/gateway/src/imageproxy.ts": ["IMAGE_PROXY_PRIVATE_TARGETS"],
  "apps/gateway/src/oauth/oauth.ts": ["OAUTH_CIMD_ALLOW_LOOPBACK"],
};

/** The switch names `text` reads, sorted and unique. */
export function switchesIn(text: string): string[] {
  return [...new Set(text.match(SWITCH) ?? [])].sort();
}

/** What a list's refusals say: why an unlisted use is refused, and the list's name. */
interface ListParams {
  readonly why: string;
  readonly list: string;
}

/**
 * Every refusal, given each file's names (`found`) and a list (`remaining`): a name a file uses
 * that isn't listed for it, and a listed name the file no longer uses.
 */
export function switchRefusals(
  found: ReadonlyMap<string, readonly string[]>,
  remaining: Readonly<Record<string, readonly string[]>>,
  params: ListParams = {
    why: "a test switch: tests get time and outbound targets from the pool, not from shipped code",
    list: "REMAINING",
  },
): string[] {
  const out: string[] = [];
  for (const [path, names] of found) {
    const allowed = new Set(remaining[path] ?? []);
    for (const n of names)
      if (!allowed.has(n)) out.push(`${path}: ${n}, ${params.why}`);
  }
  for (const [path, names] of Object.entries(remaining)) {
    const now = new Set(found.get(path) ?? []);
    for (const n of names)
      if (!now.has(n))
        out.push(
          `tests/paths/switches.ts: ${path} no longer uses ${n}: remove it from ${params.list}`,
        );
  }
  return out;
}

/** Every refusal in the tracked tree at `root`. Empty: clean. */
export function checkSwitches(root: string): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter((p) => p !== "");
  const settings = new Set(Object.keys(OPERATOR_SETTINGS));
  const shipped = new Map<string, string[]>();
  const tests = new Map<string, string[]>();
  for (const p of tracked) {
    if (!ships(p) && !testSide(p)) continue;
    const names = switchesIn(readFileSync(join(root, p), "utf8"));
    const own = ships(p)
      ? names.filter((n) => !settings.has(n))
      : names.filter((n) => settings.has(n));
    if (own.length > 0) (ships(p) ? shipped : tests).set(p, own);
  }
  const out = [
    ...switchRefusals(shipped, REMAINING),
    ...switchRefusals(tests, TESTS_REMAINING, {
      why: "an operator setting turned on by a test: the serve runs production's configuration, and a check that needs a private target answers for a public one in the pool",
      list: "TESTS_REMAINING",
    }),
  ];
  // Each operator setting's doc names it, so an operator can find what it does.
  for (const [name, doc] of Object.entries(OPERATOR_SETTINGS)) {
    let text = "";
    try {
      text = readFileSync(join(root, doc), "utf8");
    } catch {
      // Missing: refused below, as a doc that doesn't name it is.
    }
    if (!text.includes(name))
      out.push(
        `tests/paths/switches.ts: ${name}'s doc, ${doc}, doesn't name it`,
      );
  }
  return out;
}
