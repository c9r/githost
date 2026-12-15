// The packs bucket's R2 lifecycle rules (docs/selfhost/deploy.md, "Packs" and "CI logs"): what
// `pnpm selfhost` puts back on every run, and what `pnpm selfhost:check` reads to report them.
//
// R2 applies the earliest of the rules that match an object or an upload (Cloudflare's "Object
// lifecycles"), so a rule of R2's own, or the operator's, with a longer age changes nothing; one
// with a shorter age is the operator's to keep. Ages are whole days: R2 acts within a day of them.

/** An R2 lifecycle rule, in the API's shape. R2's own default rule has no prefix at all. */
export interface LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix?: string };
  deleteObjectsTransition?: { condition: { type: "Age"; maxAge: number } };
  abortMultipartUploadsTransition?: {
    condition: { type: "Age"; maxAge: number };
  };
}

/** One of githost's rules: what it does, to what, after how many days. */
export interface GithostRule {
  name: string;
  action: "expire" | "abort uploads";
  prefix: string;
  days: number;
}

export const LIFECYCLE: readonly GithostRule[] = [
  // Temporary objects: fetch packs a failed response left behind, archives, import uploads. The
  // gateway and the engine write them expecting this rule (apps/gateway/src/layout.ts).
  { name: "expire-fetch-tmp", action: "expire", prefix: "tmp/", days: 1 },
  // Live CI log parts, which nothing deletes by request (whole logs stay).
  { name: "expire-ci-live", action: "expire", prefix: "ci/live/", days: 7 },
  // Multipart uploads nobody finished: a killed runner's artifact or cache, a fetch pack whose
  // Worker died, an import or a release asset whose client went away. R2's own default rule waits
  // 7 days, and the parts are billed storage all that time (the dogfood's stand-in held 11.6 GB of
  // them). The uploads githost makes itself finish in minutes; the slowest real ones are
  // client-driven (imports, release assets over 100 MB), part by part over a slow link, and a
  // client may pause overnight. Two days stays well clear of those; R2 may take a day more to act.
  {
    name: "abort-multipart",
    action: "abort uploads",
    prefix: "",
    days: 2,
  },
  // CI's objects past the longest retention a repository may set (MAX_RETENTION_DAYS, 90): logs,
  // artifacts and summaries a missed sweep left behind. A cache entry created longer ago than this
  // goes too, used or not, and the next restore misses.
  { name: "expire-ci", action: "expire", prefix: "ci/", days: 90 },
];

/** A rule in the API's shape. */
export function apiRule(r: GithostRule): LifecycleRule {
  const condition = { type: "Age" as const, maxAge: r.days * 86400 };
  return {
    id: r.name,
    enabled: true,
    conditions: { prefix: r.prefix },
    ...(r.action === "expire"
      ? { deleteObjectsTransition: { condition } }
      : { abortMultipartUploadsTransition: { condition } }),
  };
}

/** A rule as a line of output: "expire-fetch-tmp: expire tmp/ after 1 day". */
export function describe(r: GithostRule): string {
  return `${r.name}: ${r.action} ${r.prefix !== "" ? r.prefix : "everything"} after ${r.days} day${r.days === 1 ? "" : "s"}`;
}

/**
 * Whether the bucket's `rules` do what `want` does, whatever the rules are called: an enabled rule
 * of the same action, over a prefix that covers `want`'s, acting as soon or sooner.
 */
export function covered(rules: LifecycleRule[], want: GithostRule): boolean {
  return rules.some((r) => {
    const t =
      want.action === "expire"
        ? r.deleteObjectsTransition
        : r.abortMultipartUploadsTransition;
    return (
      r.enabled &&
      t !== undefined &&
      t.condition.maxAge <= want.days * 86400 &&
      want.prefix.startsWith(r.conditions.prefix ?? "")
    );
  });
}
