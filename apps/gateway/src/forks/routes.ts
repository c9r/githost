// Forks, GitHub v3-shaped (docs/api/releases.md, "Forks"). code-releases.
//
// A fork shares its parent's packs in R2: its pack list starts as the parent's, registered with
// the network's ledger so neither side's repack deletes what the other still lists. The ledger
// names repositories by storage key (`r<id>`), which renames don't change. Creating a fork is a
// fixed number of subrequests: authorize (3), the owner check (≤1), the parent snapshot, the
// directory claim, the new Repo DO and the settle (createRepo, 3), the ledger, and the fork's init: ≤11.
import { parseJson, isJsonObject, type JsonObject } from "../json";
import {
  type Env,
  json,
  publicOrigin,
  repoStub,
  accountStubByLogin,
} from "../env";
import { ghError, type Route, type V3Ctx } from "../v3mount";
import { authorize } from "../auth/authorize";
import { fineGrainedWrite } from "../auth/can";
import { createRepo, type NewGrant } from "../accounts/create";
import {
  ACCEPTANCE_ORG,
  parseRepo,
  type RepoRef,
  storageKey,
  validAcceptanceLogin,
  validLogin,
  validRepoName,
} from "../accounts/names";
import { adopt } from "./adopt";
import { ghRefusal } from "../plans/plans-refusal";
import { ledgerName } from "./store";
import { nodeId } from "../api/graphql/ids";
import type { Actor } from "../repo";

/** The caller as `repo`'s Repo DO names its actor. */
const actorIn = (c: V3Ctx, repo: string): Actor => ({
  repo,
  name: c.auth.actor.name,
  kind: c.auth.actor.kind,
  ...(c.auth.actor.id !== undefined ? { id: c.auth.actor.id } : {}),
});

/**
 * A repository in GitHub's shape. `id`, when known, gives its node_id (GraphQL's, api/graphql/ids.ts);
 * the forks list has no ids (the forks table keeps names), so its rows carry neither, as before.
 */
function repoOut(
  env: Env,
  url: URL,
  full: string,
  id: number | null,
  extra: Record<string, unknown> = {},
) {
  const origin = publicOrigin(env, url);
  const [owner, name] = full.split("/");
  // Every caller passes a full owner/name.
  if (owner === undefined || name === undefined)
    throw new Error(`not an owner/name: ${full}`);
  return {
    ...(id !== null
      ? { id, node_id: nodeId("Repository", { id, owner, name }) }
      : {}),
    name,
    full_name: full,
    owner: { login: owner },
    private: true,
    html_url: `${origin}/${full}`,
    url: `${origin}/api/v3/repos/${full}`,
    clone_url: `${origin}/${full}.git`,
    forks_url: `${origin}/api/v3/repos/${full}/forks`,
    ...extra,
  };
}

const invalid = (field: string, code = "invalid", message?: string) =>
  ghError(422, "Validation Failed", {
    errors: [
      {
        resource: "Repository",
        field,
        code,
        ...(message !== undefined ? { message } : {}),
      },
    ],
  });

/**
 * `POST /repos/{o}/{r}/forks {organization?, name?, default_branch_only?}`: the fork is
 * `<organization or you>/<name or the parent's name>`. As for creating a repository: site
 * administrators fork anywhere, people into their own namespace, org owners into their org.
 */
async function createFork(c: V3Ctx): Promise<Response> {
  let v: JsonObject = {};
  if (c.req.headers.get("content-length") !== "0" && c.req.body !== null) {
    try {
      const x = parseJson(await c.req.text());
      if (isJsonObject(x)) v = x;
    } catch {
      // GitHub accepts an empty body
    }
  }
  const s = c.auth.subject;
  // Reading the parent is can()'s (the route's action); creating the fork is a repository
  // creation, under the rule for fine-grained tokens that POST /user/repos follows.
  const refused =
    s.token !== null ? fineGrainedWrite(s.token, "create-repository") : null;
  if (refused !== null) return ghError(403, refused);
  const login = s.type === "Anonymous" || s.id === null ? undefined : s.login; // the built-in admin has no namespace
  const owner =
    typeof v.organization === "string" && v.organization !== ""
      ? v.organization
      : (login ?? c.repo.owner);
  if (!(validLogin(owner) || validAcceptanceLogin(owner)))
    return invalid("organization");
  if (!s.siteAdmin && owner.toLowerCase() !== login?.toLowerCase()) {
    const view = await accountStubByLogin(c.env, owner).ownerView(
      login ?? null,
    );
    if (view?.membership?.role !== "owner")
      return ghError(
        403,
        "you can fork into your own account, or an organization you own",
      );
  }
  const sameOwner = owner.toLowerCase() === c.repo.owner.toLowerCase();
  const name =
    typeof v.name === "string" && v.name !== ""
      ? v.name
      : sameOwner
        ? `${c.repo.name}-${c.auth.actor.name}`.slice(0, 100)
        : c.repo.name;
  if (!validRepoName(name)) return invalid("name");
  const full = `${owner}/${name}`;
  // Claim the name first (the directory, then the new Repo DO), so a taken name records nothing.
  // The forker administers a fork made into an org; in their own namespace they own it already.
  const grants: NewGrant[] =
    login !== undefined && owner.toLowerCase() !== login.toLowerCase()
      ? [{ login, role: "admin", refs: null, paths: null }]
      : [];
  const visibility =
    owner.toLowerCase() === ACCEPTANCE_ORG
      ? "private"
      : (c.auth.policy?.visibility ?? "private");
  const made = await createRepo(c.env, owner, name, {
    grants,
    visibility,
    by: c.auth.actor,
  });
  if (made === "exists")
    return invalid(
      "name",
      "already_exists",
      `${full} already exists; pass {"name": ...}`,
    );
  if (made === "no owner")
    return invalid("organization", "invalid", `no account ${owner}`);
  if ("refused" in made) {
    const g = ghRefusal(made.refused, publicOrigin(c.env, c.url));
    return ghError(403, g.message, g.extra);
  }
  const fork = made as RepoRef;
  const parent = repoOut(c.env, c.url, c.repo.full, c.repo.id);
  const forkee = repoOut(c.env, c.url, fork.full, fork.id, {
    fork: true,
    parent,
    source: parent,
  });
  // The parent records the fork and emits GitHub's `fork` event (payload `forkee`) at once.
  const byParent = actorIn(c, c.repo.handle);
  const snap = await c.stub.forkSnapshot(
    byParent,
    forkee,
    v.default_branch_only === true,
  );
  const keys = snap.packs.map((p) => p.key);
  const ledger = repoStub(c.env, ledgerName(snap.network));
  await ledger.borrowPacks(c.repo.key, fork.key, keys);
  const actor = actorIn(c, fork.handle);
  if (
    !(await repoStub(c.env, fork.full).initFork(actor, {
      parent: c.repo.full,
      parentId: c.repo.id,
      network: snap.network,
      refs: snap.refs,
      packs: snap.packs,
    }))
  ) {
    // On failure, let go of the borrowed packs again, or the ledger would keep them forever.
    await ledger.releasePacks(fork.key, keys);
    return ghError(409, `${fork.full} was set up meanwhile; pick another name`);
  }
  return json(
    {
      ...forkee,
      default_branch: (snap.head ?? "refs/heads/main").replace(
        /^refs\/heads\//,
        "",
      ),
    },
    202,
  );
}

/** A query parameter as a number; absent, 0 and non-numbers give the default. */
function numberOr(raw: string | null, dflt: number): number {
  const n = Number(raw ?? dflt);
  return Number.isNaN(n) || n === 0 ? dflt : n;
}

async function listForks(c: V3Ctx): Promise<Response> {
  const per = Math.min(
    Math.max(numberOr(c.url.searchParams.get("per_page"), 30), 1),
    100,
  );
  const page = Math.max(numberOr(c.url.searchParams.get("page"), 1), 1);
  const rows = await c.stub.listForks(per + 1, (page - 1) * per);
  const res = json(
    rows.slice(0, per).map((f) =>
      repoOut(c.env, c.url, f.name, null, {
        fork: true,
        created_at: new Date(f.at).toISOString(),
        forked_by: f.by,
      }),
    ),
  );
  if (rows.length > per) {
    const u = new URL(c.url);
    u.searchParams.set("page", String(page + 1));
    u.searchParams.set("per_page", String(per));
    res.headers.set("link", `<${u.toString()}>; rel="next"`);
  }
  return res;
}

/**
 * `POST /repos/{o}/{fork}/merge-upstream {branch}`: fast-forward the fork's branch to its
 * parent's. The parent's new objects come in through the engine (adopt), never the client.
 * Fixed 11 subrequests: authorize() on the fork (3), fork info, authorize() on the parent (3),
 * both states, engine, update.
 */
async function mergeUpstream(c: V3Ctx): Promise<Response> {
  let v: JsonObject;
  try {
    const x = parseJson(await c.req.text());
    v = isJsonObject(x) ? x : {};
  } catch {
    return ghError(400, "Problems parsing JSON");
  }
  if (typeof v.branch !== "string" || v.branch === "")
    return ghError(422, "Validation Failed", {
      errors: [
        { resource: "Repository", field: "branch", code: "missing_field" },
      ],
    });
  const ref = v.branch.startsWith("refs/heads/")
    ? v.branch
    : `refs/heads/${v.branch}`;
  const branch = ref.slice("refs/heads/".length);
  const d = c.auth.can("contents:write", ref);
  if (!d.ok)
    return ghError(
      d.status,
      d.reason,
      d.hint !== undefined ? { hint: d.hint } : {},
    );
  const { parent, parentId } = await c.stub.forkInfo();
  if (parent === null) return ghError(422, "this repository is not a fork");
  const prn = parseRepo(parent);
  if (prn === undefined)
    return ghError(404, "the parent repository is not visible to you");
  const pa = await authorize(c.env, c.req, prn);
  const policy = pa.policy;
  if (policy === null || !pa.can("contents:read").ok)
    return ghError(404, "the parent repository is not visible to you");
  // A deleted parent's name may be taken again: that repository is not this fork's parent.
  if (parentId !== null && policy.id !== parentId)
    return ghError(404, "the parent repository no longer exists");
  const [ps, fs] = await Promise.all([
    repoStub(c.env, prn.full).state(),
    c.stub.state(),
  ]);
  const up = ps.refs.find((r) => r.name === ref)?.oid;
  if (up === undefined)
    return ghError(422, `the parent has no branch ${branch}`);
  const cur = fs.refs.find((r) => r.name === ref)?.oid;
  const out = { base_branch: `${policy.owner}:${branch}` };
  if (cur === up)
    return json({
      message: "This branch is not behind the upstream",
      merge_type: "none",
      ...out,
    });
  const a = await adopt(c.env, {
    target: c.repo.key,
    targetPacks: fs.packs,
    source: storageKey(policy.id),
    sourcePacks: ps.packs,
    head: up,
    have: fs.refs
      .filter((r) => !r.name.startsWith("refs/reviews/"))
      .map((r) => r.oid),
    ...(cur !== undefined ? { ancestor: cur } : {}),
    agent: c.auth.actor.name,
  });
  if (!a.fastForward)
    return ghError(
      409,
      `${branch} has diverged from the upstream; merge it locally and push`,
    );
  const [r] = await c.stub.update(
    actorIn(c, c.repo.handle),
    [{ ref, old: cur ?? "0".repeat(40), new: up }],
    true,
    a.pack,
    undefined,
    // Push hooks judge the fork's branch moving to the upstream's, as a push of it.
    {
      admin: c.auth.role() === "admin",
      adminOnly:
        "A fork's sync checks no path grants, so it brings a change to .githost/ only for an admin: push the change, or commit it through the files API.",
    },
  );
  if (r === undefined) throw new Error("update answers each ref it is given");
  if (r.error !== null) {
    // Keep the engine's cache and the pack list in step (forks/adopt.ts).
    if (a.pack !== undefined)
      await c.stub.addPack(
        a.pack.key,
        a.pack.objects,
        a.pack.bytes,
        a.pack.duplicates,
        a.pack.agent,
        a.pack.known,
        a.pack.commits,
      );
    // A lost race is a retry; anything else (a push hook's refusal, its lines) is said as is.
    return r.error.startsWith("stale info")
      ? ghError(409, `${branch} moved meanwhile; retry`)
      : ghError(422, r.error);
  }
  return json({
    message: `Successfully fetched and fast-forwarded from upstream ${policy.owner}/${policy.name}:${branch}`,
    merge_type: "fast-forward",
    ...out,
  });
}

/**
 * Ours, administrators only: `GET /repos/{o}/{r}/forks/network` → this repository's place in its
 * network: parent, network id, live packs, packs awaiting collection, and the ledger's holders
 * of its live packs. For operators and tests. 4 subrequests.
 *
 * Bounded: at most NETWORK_LIST packs and NETWORK_LIST garbage, each with its total
 * (`packs_total`, `garbage_total`), and at most NETWORK_HOLDERS holders a pack, with each pack's
 * count (`holder_counts`). `truncated` says whether anything was left out.
 */
async function network(c: V3Ctx): Promise<Response> {
  if (!c.principal.admin) return ghError(404, "Not Found");
  const n = await c.stub.networkInfo();
  const h =
    n.network !== null
      ? await repoStub(c.env, ledgerName(n.network)).packHolders([
          ...n.packs,
          ...n.garbage,
        ])
      : { holders: {}, counts: {} };
  const truncated =
    n.packs_total > n.packs.length ||
    n.garbage_total > n.garbage.length ||
    Object.entries(h.counts).some(
      ([k, count]) => count > (h.holders[k]?.length ?? 0),
    );
  return json({
    ...n,
    holders: h.holders,
    holder_counts: h.counts,
    truncated,
  });
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/forks/network",
    action: "metadata:read",
    handler: network,
  },
  {
    method: "POST",
    pattern: "/repos/:owner/:repo/merge-upstream",
    action: "contents:write",
    handler: mergeUpstream,
  },
  {
    method: "POST",
    pattern: "/repos/:owner/:repo/forks",
    action: "contents:read",
    handler: createFork,
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/forks",
    action: "metadata:read",
    handler: listForks,
  },
];
