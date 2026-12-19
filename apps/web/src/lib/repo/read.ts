// A repository page's own reads, on the target clients: the repository as the header and the code
// pages read it (lib/api.ts RepoDetail, which the gateway's GET /api/repos/:repo answered), and
// its branches and tags for the ref pickers (lib/api.ts Ref[], the gateway's GET .../refs).
//
// Bounds, in subrequests: readRepo 2 (the directory's name lookup, the Repo object's view, which
// itself asks the payer's Tenant at most twice);
// readRefs 2 (a page of branches and a page of tags from the Repo object, in parallel), and with
// `totals` 1 more when either is capped (GET /refs/counts).

import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as PullsClient from "@githost/repo/pulls-client";
import * as RefsClient from "@githost/repo/refs-client";
import * as RepoClient from "@githost/repo/repo-client";
import type * as Repo from "@githost/repo/repo";
import type { Ref, RepoDetail, RepoPermissions, Role } from "../api";
import type { Services } from "../services/request";

/** The repository, its id and its view, or the name it now goes by. */
export type RepoRead =
  | {
      moved: false;
      repoId: number;
      detail: RepoDetail;
      /** Open pull requests, for the header's counter. */
      openPulls: number;
      view: Repo.View;
    }
  | { moved: true; fullName: string };

/** The most branches, and the most tags, a ref picker lists: one page of each. */
export const REFS_LISTED = 100;

const RANK: readonly Repo.Permission[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];
const atLeast = (p: Repo.Permission | null, q: Repo.Permission): boolean =>
  p !== null && RANK.indexOf(p) >= RANK.indexOf(q);

/** The gateway's three-role view of a permission (lib/can.ts reads both). */
function roleOf(p: Repo.Permission | null): Role {
  return atLeast(p, "maintain")
    ? "admin"
    : atLeast(p, "write")
      ? "writer"
      : "reader";
}

/** GitHub's `permissions` object for a permission. */
function permissionsOf(p: Repo.Permission | null): RepoPermissions {
  return {
    admin: atLeast(p, "admin"),
    maintain: atLeast(p, "maintain"),
    push: atLeast(p, "write"),
    triage: atLeast(p, "triage"),
    pull: true,
  };
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** `owner/name` as the pages name a repository; a bare name is the acceptance org's. */
/** A repository's owner and name from its handle (`owner/name`, or an acceptance repository's name alone). */
export function split(handle: string): { owner: string; name: string } {
  const i = handle.indexOf("/");
  return i < 0
    ? { owner: "acceptance", name: handle }
    : { owner: handle.slice(0, i), name: handle.slice(i + 1) };
}

/**
 * The pull requests a commit landed in (repo's GET /commits/:oid/pulls), by the repository's name:
 * the directory's lookup, then the Repo object (2 subrequests). [] when either fails: the commit
 * page shows the commit without the link.
 */
export async function commitPulls(
  s: Services,
  handle: string,
  oid: string,
): Promise<{ number: number; merged: boolean }[]> {
  try {
    const { owner, name } = split(handle);
    const dir = await s.directory();
    s.budget.spend("directory repo by name");
    const d = await repoByName(dir, owner, name);
    if (d === undefined) return [];
    return await commitPullsOf(s, d.id, oid);
  } catch {
    return [];
  }
}

/** The pull requests whose commits hold `oid`, in a repository already found (1 subrequest; none on a failed read). */
export async function commitPullsOf(
  s: Services,
  repoId: number,
  oid: string,
): Promise<{ number: number; merged: boolean }[]> {
  try {
    const e = await s.env();
    const page = await s.withSeal((on) => {
      s.budget.spend("repo commit pulls");
      return PullsClient.commitPulls(
        { RepoDomain: e.RepoDomain, token: on ?? undefined },
        repoId,
        oid,
      );
    });
    return page.items.map((p) => ({
      number: p.number,
      merged: p.merged !== null,
    }));
  } catch {
    return [];
  }
}

type PlanWarning = NonNullable<RepoDetail["plan_warnings"]>[number];

/**
 * The payer's storage and CI warnings as the header reads them. Repositories have no line there:
 * the count only refuses a new one, which the create form says.
 */
function planWarnings(u: NonNullable<Repo.View["usage"]>): PlanWarning[] {
  const l = u.limits;
  if (l.unlimited) return [];
  const out: PlanWarning[] = [];
  for (const w of u.warnings) {
    if (w.limit === "repos") continue;
    const storage = w.limit === "storage";
    // CI in minutes, as the plan names it.
    const included = storage ? l.storageBytes : Math.floor(l.ciSeconds / 60);
    const refusedAt = Math.floor(included * l.grace);
    out.push({
      code: storage ? "storage_warning" : "ci_minutes_warning",
      level: w.level,
      plan: l.plan,
      included,
      refused_at: refusedAt,
      message:
        (storage ? "Storage" : "CI minutes") +
        ` at ${String(w.level)}% of the ${l.label} plan; past ${String(Math.round(l.grace * 100))}%, ` +
        (storage
          ? "pushes and uploads are refused."
          : "new CI runs are refused."),
    });
  }
  return out;
}

/** The repository `handle` names, as the viewer may see it; 404 (HttpError) when they may not. */
export async function readRepo(s: Services, handle: string): Promise<RepoRead> {
  const { owner, name } = split(handle);
  const [e, dir] = await Promise.all([s.env(), s.directory()]);
  s.budget.spend("directory repo by name");
  const d = await repoByName(dir, owner, name);
  if (d === undefined) throw notFound();
  // Repo answers first, even for an old name: it refuses (404) whoever may not read the
  // repository, so an old name never tells them the new one (as REST's getRepo).
  const view = await s.withSeal((on) => {
    s.budget.spend("repo view");
    return RepoClient.get(
      { RepoDomain: e.RepoDomain, token: on ?? undefined },
      d.id,
    );
  });
  if (d.redirected) return { moved: true, fullName: d.owner + "/" + d.name };
  const p = view.permission;
  const full = d.owner + "/" + d.name;
  const detail: RepoDetail = {
    name: full,
    full_name: full,
    owner: d.owner,
    id: d.id,
    description: view.repo.description,
    // The header knows public and private; an internal repository isn't public, so it reads private.
    visibility: view.repo.visibility === "public" ? "public" : "private",
    url:
      e.PUBLIC_ORIGIN +
      "/" +
      encodeURIComponent(d.owner) +
      "/" +
      encodeURIComponent(d.name) +
      ".git",
    archived: view.repo.settings.archived,
    role: roleOf(p),
    permissions: permissionsOf(p),
    // The pages read the default branch as the gateway named it: the full ref.
    defaultBranch: view.empty
      ? null
      : view.repo.defaultBranch.startsWith("refs/")
        ? view.repo.defaultBranch
        : "refs/heads/" + view.repo.defaultBranch,
    createdAt: view.repo.createdAt,
    protected: [...view.protectedRefs],
    inside: view.inside,
    record: view.record,
    issue_files: view.issueFiles,
    has_wiki: view.repo.settings.hasWiki,
    forks_count: view.forksCount ?? 0,
    // Everyone who can read it may open its Agents page once an administrator says so; until then,
    // those with a role in it.
    agents_page: view.repo.settings.publicStatuses || view.inside,
    // For an administrator, the payer's warnings (repo reads them from its Tenant); else none.
    ...(view.usage === null ? {} : { plan_warnings: planWarnings(view.usage) }),
  };
  return {
    moved: false,
    repoId: d.id,
    detail,
    openPulls: view.openPulls,
    view,
  };
}

/** Whether a protected pattern (a ref name, or a glob with `*`) covers the ref. */
export function covers(pattern: string, ref: string): boolean {
  const short = ref.replace(/^refs\/(heads|tags)\//, "");
  const re = new RegExp(
    "^" +
      pattern
        .split("*")
        .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*") +
      "$",
  );
  return re.test(ref) || re.test(short);
}

/** Which of a picker's lists stop at REFS_LISTED, with more past them. */
export interface RefsCapped {
  branches: boolean;
  tags: boolean;
  /** The repository's totals, read only when a page is capped and the caller asked for them. */
  totals?: { branches: number; tags: number } | undefined;
}

/**
 * The first REFS_LISTED branches and the first REFS_LISTED tags, the default branch
 * and then the latest pushed leading, and which have more.
 * With `totals`, a capped page also reads the repository's counts (1 more, only then).
 */
export async function readRefs(
  s: Services,
  r: { repoId: number; detail: RepoDetail },
  opts: { totals?: boolean } = {},
): Promise<{ refs: Ref[]; capped: RefsCapped }> {
  const e = await s.env();
  // Both pages under one seal: a stale grant re-makes the pair with the fresh one.
  const [heads, tags] = await s.withSeal((on) => {
    const access = { RepoDomain: e.RepoDomain, token: on ?? undefined };
    s.budget.spend("repo branches");
    s.budget.spend("repo tags");
    return Promise.all(
      ["refs/heads/", "refs/tags/"].map((prefix) =>
        RefsClient.recent(access, r.repoId, {
          prefix,
          limit: REFS_LISTED,
        }),
      ),
    );
  });
  const refs = [...heads!.items, ...tags!.items].map((x) => ({
    name: x.name,
    oid: x.oid,
    peeled: x.peeled,
    protected: r.detail.protected.some((p) => covers(p, x.name)),
  }));
  const capped = { branches: heads!.next !== null, tags: tags!.next !== null };
  if (opts.totals !== true || !(capped.branches || capped.tags))
    return { refs, capped };
  // The totals are a side column's words: without them it says "100+".
  const totals = await s
    .withSeal((on) => {
      s.budget.spend("repo ref counts");
      return RefsClient.counts(
        { RepoDomain: e.RepoDomain, token: on ?? undefined },
        r.repoId,
      );
    })
    .catch(() => undefined);
  return { refs, capped: { ...capped, totals } };
}
