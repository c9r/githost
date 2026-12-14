// Code owners (docs/api/pulls.md "Code owners"): the engine reads CODEOWNERS at the base tip and the
// whole change, and returns the distinct owner sets of the lines that decide a changed path
// (crates/engine/src/owners.rs), on the mergeability call that already runs; the Repo DO keeps
// them in `reviews.checked` beside mergeability, for that (head, tip). From there, in the DO and
// without subrequests: the gate asks which sets still lack an approval (codeOwnerReview), and
// the owners are asked for a review once per head (ownersToRequest).
import type { SqlStorage } from "@cloudflare/workers-types";

/** What the engine returns for one (head, tip). */
export interface Owners {
  /** The CODEOWNERS file used, or null if the base has none. */
  file: string | null;
  /**
   * Distinct owner sets: `login` or `org/team`, lower case, with how many of the changed paths
   * each decides and the first 3 of them (absent in results stored before they were counted).
   */
  sets: {
    pattern: string;
    owners: string[];
    paths?: number;
    sample?: string[];
  }[];
  /** Changed paths no line gives an owner, and the first 3 (absent in older stored results). */
  unowned?: number;
  unowned_sample?: string[];
  /** Changed paths looked at. */
  paths: number;
  /** More than 50 sets: the rest aren't listed, and the requirement can't be met by reviews. */
  truncated: boolean;
  /**
   * Why the file was found but not read (over 3 MB): no sets then, and a rule that requires code
   * owners can't be met by reviews, rather than requiring no one.
   */
  error?: string | undefined;
}

export interface CodeOwnerReview {
  /** Sets with no approval from one of their owners (each a list of logins and org/teams). */
  needed: string[][];
  /** Owners are known for the current head and the base's tip. */
  known: boolean;
  truncated: boolean;
  /** The CODEOWNERS file couldn't be read (Owners.error), with its path. */
  error?: { file: string | null; message: string } | undefined;
}

/** reviews.checked as JSON, the keys read here (pulls/routes.ts live() writes owners only when known). */
type Checked = {
  head?: string | undefined;
  tip?: string | undefined;
  owners?: Owners | undefined;
};

/** The owners stored for pull request `n`'s current head and its base's current tip, or undefined. */
export function storedOwners(
  sql: SqlStorage,
  n: number,
): { owners: Owners; author: string } | undefined {
  const r = sql
    .exec<{
      head: string;
      target: string;
      author: string;
      checked: string | null;
    }>("SELECT head, target, author, checked FROM reviews WHERE id = ?", n)
    .toArray()[0];
  if (r === undefined || r.checked === null) return undefined;
  const tip =
    sql
      .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", r.target)
      .toArray()[0]?.oid ?? null;
  const c = JSON.parse(r.checked) as Checked;
  if (
    c.owners === undefined ||
    c.head !== r.head ||
    c.tip !== (tip ?? "0".repeat(40))
  )
    return undefined;
  return { owners: c.owners, author: r.author };
}

/**
 * Which code-owner sets of pull request `n` still lack an approval among `approvers` (the
 * gate's list: approvals that count at the current head). An `org/team` owner is met by an
 * approver who was in that team when they approved (the verdict keeps their teams; membership
 * changed later isn't seen). The pull request's author never counts, even as an owner.
 */
export function codeOwnerReview(
  sql: SqlStorage,
  n: number,
  approvers: string[],
): CodeOwnerReview {
  const s = storedOwners(sql, n);
  if (s === undefined) return { needed: [], known: false, truncated: false };
  const author = s.author.toLowerCase();
  const who = approvers.map((a) => a.toLowerCase()).filter((a) => a !== author);
  const teams = new Set<string>();
  if (
    who.length > 0 &&
    s.owners.sets.some((x) => x.owners.some((o) => o.includes("/")))
  ) {
    // Each approver's teams, as their latest approval recorded them (≤ MAX_REVIEWERS approvers: gate.ts).
    for (const v of sql.exec<{ by: string; teams: string | null }>(
      `SELECT v.by, v.teams FROM verdicts v WHERE v.review = ? AND v.state = 'APPROVED'
         AND v.id = (SELECT MAX(id) FROM verdicts w WHERE w.review = v.review AND w.by = v.by AND w.verdict IN ('approve', 'reject'))`,
      n,
    ))
      if (who.includes(v.by.toLowerCase()))
        for (const t of JSON.parse(v.teams ?? "[]") as string[])
          teams.add(t.toLowerCase());
  }
  const met = (o: string) => (o.includes("/") ? teams.has(o) : who.includes(o));
  return {
    needed: s.owners.sets
      .filter((x) => !x.owners.some(met))
      .map((x) => x.owners),
    known: true,
    truncated: s.owners.truncated,
    ...(s.owners.error !== undefined
      ? { error: { file: s.owners.file, message: s.owners.error } }
      : {}),
  };
}

/** Owners (logins, not teams) to ask for a review now that `owners` are known for the head. */
export function ownersToRequest(
  owners: Owners,
  author: string,
  requested: string[],
): string[] {
  const a = author.toLowerCase();
  const have = new Set(requested.map((r) => r.toLowerCase()));
  const out = new Set<string>();
  for (const s of owners.sets)
    for (const o of s.owners)
      if (!o.includes("/") && o !== a && !have.has(o)) out.add(o);
  return [...out].sort().slice(0, 15);
}

/**
 * The caller's teams in the repository owner's org, as CODEOWNERS names them (`org/slug`).
 * By slug: `teams` holds team ids (for can()), `slugs` the same teams' slugs.
 */
/** `subject`'s teams in `owner`'s org, by the org's id for each (as can() matches team grants). */
export function teamIdsOf(
  subject: { orgs: Record<string, { teams: string[] }> },
  owner: string,
): string[] {
  return (
    Object.entries(subject.orgs).find(
      ([o]) => o.toLowerCase() === owner.toLowerCase(),
    )?.[1].teams ?? []
  );
}

export function teamsOf(
  subject: { orgs: Record<string, { teams: string[]; slugs?: string[] }> },
  owner: string,
): string[] {
  const org = Object.entries(subject.orgs).find(
    ([o]) => o.toLowerCase() === owner.toLowerCase(),
  )?.[1];
  return org === undefined
    ? []
    : (org.slugs ?? []).map((t) => `${owner}/${t}`.toLowerCase());
}
