// Forks, GitHub v3-shaped (docs/API.md, "Forks"). code-releases.
//
// A fork shares its parent's packs in R2: its pack list starts as the parent's, registered with
// the network's ledger so neither side's repack deletes what the other still lists. Creating
// one is a fixed 7 subrequests: authenticate, access, name check, parent snapshot, ledger,
// fork init, registry.
import { type Env, json, publicOrigin, registry, repoStub, validRepoName } from "../env";
import type { Principal } from "../registry";
import { ghError, type Route, type V3Ctx } from "../v3mount";
import { pushPolicy } from "../policy";
import { adopt } from "./adopt";
import { ledgerName } from "./store";

function repoOut(env: Env, url: URL, owner: string, name: string, extra: Record<string, unknown> = {}) {
  const origin = publicOrigin(env, url);
  return {
    id: 0,
    node_id: btoa(`R_${name}`),
    name,
    full_name: `${owner}/${name}`,
    owner: { login: owner, type: "Organization" },
    private: true,
    html_url: `${origin}/${owner}/${name}`,
    url: `${origin}/api/v3/repos/${owner}/${name}`,
    clone_url: `${origin}/${name}.git`,
    forks_url: `${origin}/api/v3/repos/${owner}/${name}/forks`,
    ...extra,
  };
}

/** Default name for p's fork of `repo` (becomes `<p>/<repo>` once namespaces land). */
const defaultName = (repo: string, p: Principal) => `${repo}-${p.name}`.slice(0, 100);

async function createFork(c: V3Ctx): Promise<Response> {
  let v: Record<string, unknown> = {};
  if (c.req.headers.get("content-length") !== "0" && c.req.body) {
    try {
      const x = await c.req.json();
      if (x && typeof x === "object" && !Array.isArray(x)) v = x as Record<string, unknown>;
    } catch {
      // GitHub accepts an empty body
    }
  }
  const name = typeof v.name === "string" && v.name ? v.name : defaultName(c.repo, c.principal);
  if (!validRepoName(name)) return ghError(422, "Validation Failed", { errors: [{ resource: "Repository", field: "name", code: "invalid" }] });
  const reg = registry(c.env);
  if (await reg.repoExists(name))
    return ghError(422, "Validation Failed", { errors: [{ resource: "Repository", field: "name", code: "already_exists", message: `name already exists; pass {"name": ...}` }] });
  const snap = await c.stub.forkSnapshot(name, c.principal.name, v.default_branch_only === true);
  const fork = repoStub(c.env, name);
  await repoStub(c.env, ledgerName(snap.network)).borrowPacks(
    c.repo,
    name,
    snap.packs.map((p) => p.key),
  );
  const actor = { repo: name, name: c.principal.name, kind: c.principal.kind };
  // On failure, let go of the borrowed packs again, or the ledger would keep them forever.
  const undo = () => repoStub(c.env, ledgerName(snap.network)).releasePacks(name, snap.packs.map((p) => p.key));
  if (!(await fork.initFork(actor, { parent: c.repo, network: snap.network, refs: snap.refs, packs: snap.packs }))) {
    await undo();
    return ghError(409, "a repository by that name is being created; pick another name");
  }
  if (!(await reg.createRepo(name, c.principal.admin ? [] : [c.principal.name], []))) {
    await undo();
    return ghError(409, "the name was taken meanwhile; pick another name");
  }
  const parent = repoOut(c.env, c.url, c.params.owner, c.repo);
  const body = repoOut(c.env, c.url, c.params.owner, name, {
    fork: true,
    default_branch: (snap.head ?? "refs/heads/main").replace(/^refs\/heads\//, ""),
    parent,
    source: parent,
  });
  return json(body, 202);
}

async function listForks(c: V3Ctx): Promise<Response> {
  const per = Math.min(Math.max(Number(c.url.searchParams.get("per_page") ?? 30) || 30, 1), 100);
  const page = Math.max(Number(c.url.searchParams.get("page") ?? 1) || 1, 1);
  const rows = await c.stub.listForks(per + 1, (page - 1) * per);
  const res = json(
    rows.slice(0, per).map((f) => repoOut(c.env, c.url, c.params.owner, f.name, { fork: true, created_at: new Date(f.at).toISOString(), forked_by: f.by })),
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
 * Fixed 8 subrequests: auth, access, fork info, parent access, both states, engine, update.
 */
async function mergeUpstream(c: V3Ctx): Promise<Response> {
  let v: Record<string, unknown> = {};
  try {
    v = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return ghError(400, "Problems parsing JSON");
  }
  if (typeof v.branch !== "string" || !v.branch) return ghError(422, "Validation Failed", { errors: [{ resource: "Repository", field: "branch", code: "missing_field" }] });
  const ref = v.branch.startsWith("refs/heads/") ? v.branch : `refs/heads/${v.branch}`;
  const branch = ref.slice("refs/heads/".length);
  if (!c.can("contents:write", ref)) return ghError(403, `not permitted to update ${ref}`);
  const why = pushPolicy({ ref, new: "1".repeat(40) }, c.access, "commit");
  if (why) return ghError(403, why);
  const { parent } = await c.stub.forkInfo();
  if (!parent) return ghError(422, "this repository is not a fork");
  const pa = await registry(c.env).access(parent, c.principal);
  if (!pa.exists || !pa.role) return ghError(404, "the parent repository is not visible to you");
  const [ps, fs] = await Promise.all([repoStub(c.env, parent).state(), c.stub.state()]);
  const up = ps.refs.find((r) => r.name === ref)?.oid;
  if (!up) return ghError(422, `the parent has no branch ${branch}`);
  const cur = fs.refs.find((r) => r.name === ref)?.oid ?? null;
  const out = { base_branch: `${c.params.owner}:${branch}` };
  if (cur === up) return json({ message: "This branch is not behind the upstream", merge_type: "none", ...out });
  const a = await adopt(c.env, {
    target: c.repo,
    targetPacks: fs.packs,
    source: parent,
    sourcePacks: ps.packs,
    head: up,
    have: fs.refs.filter((r) => !r.name.startsWith("refs/reviews/")).map((r) => r.oid),
    ancestor: cur ?? undefined,
    agent: c.principal.name,
  });
  if (!a.fastForward) return ghError(409, `${branch} has diverged from the upstream; merge it locally and push`);
  const actor = { repo: c.repo, name: c.principal.name, kind: c.principal.kind };
  const [r] = await c.stub.update(actor, [{ ref, old: cur ?? "0".repeat(40), new: up }], true, a.pack ?? undefined);
  if (r.error) {
    // Keep the engine's cache and the pack list in step (forks/adopt.ts).
    if (a.pack) await c.stub.addPack(a.pack.key, a.pack.objects, a.pack.bytes, a.pack.duplicates, a.pack.agent, a.pack.known, a.pack.commits);
    return ghError(409, `${branch} moved meanwhile; retry`);
  }
  return json({ message: `Successfully fetched and fast-forwarded from upstream ${parent}:${branch}`, merge_type: "fast-forward", ...out });
}

/**
 * Ours, administrators only: `GET /repos/{o}/{r}/forks/network` → this repository's place in its
 * network: parent, network id, live packs, packs awaiting collection, and the ledger's holders
 * of its live packs. For operators and tests. 4 subrequests.
 */
async function network(c: V3Ctx): Promise<Response> {
  if (!c.principal.admin) return ghError(404, "Not Found");
  const n = await c.stub.networkInfo();
  const holders = n.network ? await repoStub(c.env, ledgerName(n.network)).packHolders([...n.packs, ...n.garbage]) : {};
  return json({ ...n, holders });
}

export const routes: Route[] = [
  { method: "GET", pattern: "/repos/:owner/:repo/forks/network", action: "metadata:read", handler: network },
  { method: "POST", pattern: "/repos/:owner/:repo/merge-upstream", action: "contents:write", handler: mergeUpstream },
  { method: "POST", pattern: "/repos/:owner/:repo/forks", action: "contents:read", handler: createFork },
  { method: "GET", pattern: "/repos/:owner/:repo/forks", action: "metadata:read", handler: listForks },
];
