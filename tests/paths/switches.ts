// Test switches stay out of shipped code (program projects/architecture/workarounds.md, item 4). A
// switch that only tests set (a fake clock, a relaxed SSRF guard, loopback allowed) ships in the
// production Worker beside real settings, and a misset var there turns a guard off or every alarm
// into a poll. Tests get time and outbound targets from the Vitest pool (fake timers,
// runDurableObjectAlarm, outboundService), never from a switch the app reads.
//
// Shipped is each app's src/ and its wrangler configs. What shipped code may not name: DEV_*,
// *_PRIVATE_TARGETS, *_ALLOW_LOOPBACK. The ones that remain today are listed in REMAINING, by
// file, while their checks move to the pool. The list may only shrink: a read that isn't listed
// fails, and so does a listed one that's gone, so the entry is removed with its switch. The gate's
// paths suite runs it (switches.test.ts, "the tree is clean").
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
 * The switches shipped code still reads, by file, while each one's checks move to the pool
 * (workarounds.md item 4, plat-actors). Remove an entry with its switch; never add one.
 */
export const REMAINING: Readonly<Record<string, readonly string[]>> = {
  "apps/gateway/src/devclock.ts": ["DEV_ALARM_POLL_MS", "DEV_CLOCK"],
  "apps/gateway/src/env.ts": [
    "DEV_CLOCK",
    "IMAGE_PROXY_PRIVATE_TARGETS",
    "OAUTH_CIMD_ALLOW_LOOPBACK",
    "WEBHOOK_PRIVATE_TARGETS",
  ],
  "apps/gateway/src/hooks/target.ts": ["WEBHOOK_PRIVATE_TARGETS"],
  "apps/gateway/src/imageproxy.ts": ["IMAGE_PROXY_PRIVATE_TARGETS"],
  "apps/gateway/src/oauth/oauth.ts": [
    "OAUTH_CIMD_ALLOW_LOOPBACK",
    "WEBHOOK_PRIVATE_TARGETS",
  ],
};

/** The switch names `text` reads, sorted and unique. */
export function switchesIn(text: string): string[] {
  return [...new Set(text.match(SWITCH) ?? [])].sort();
}

/**
 * Every refusal, given each shipped file's switch names (`found`) and the list (`remaining`):
 * a name a file reads that isn't listed for it, and a listed name the file no longer reads.
 */
export function switchRefusals(
  found: ReadonlyMap<string, readonly string[]>,
  remaining: Readonly<Record<string, readonly string[]>>,
): string[] {
  const out: string[] = [];
  for (const [path, names] of found) {
    const allowed = new Set(remaining[path] ?? []);
    for (const n of names)
      if (!allowed.has(n))
        out.push(
          `${path}: reads ${n}, a test switch: tests get time and outbound targets from the pool, not from shipped code`,
        );
  }
  for (const [path, names] of Object.entries(remaining)) {
    const now = new Set(found.get(path) ?? []);
    for (const n of names)
      if (!now.has(n))
        out.push(
          `tests/paths/switches.ts: ${path} no longer reads ${n}: remove it from REMAINING`,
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
    .filter((p) => p !== "" && ships(p));
  const found = new Map<string, string[]>();
  for (const p of tracked) {
    const names = switchesIn(readFileSync(join(root, p), "utf8"));
    if (names.length > 0) found.set(p, names);
  }
  return switchRefusals(found, REMAINING);
}
