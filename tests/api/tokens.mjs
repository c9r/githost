// MODEL.md §3 credentials, end to end on git and the API (the parts run.mjs's "fine-grained
// tokens" check doesn't cover; projects/platform/notebooks/accounts.md has the checklist):
// prefixes, expiry (the exact instant is a unit test: test/token-live.test.ts), revocation at once on git, permissions on fetch,
// last_used_at from git use. Run from run.mjs.
import { join } from "node:path";

export async function tokenChecks({ call, ok, check, expect, eq, git, sh, tmp, R, PORT }) {
  const bearer = (a) => `Bearer ${a.token}`;
  const V = "/api/v3";
  let tia, repo, work;
  const url = (t) => `http://${tia.name}:${encodeURIComponent(t)}@127.0.0.1:${PORT}/${tia.name}/kept.git`;
  const lsRemote = (t) => sh("git", ["ls-remote", url(t)], work);
  const mint = (body) => ok("POST", `${V}/user/tokens`, { auth: bearer(tia), body: { name: "t", repositories: [repo.full_name], ...body } });

  await check("tokens: prefixes as documented: ghp_ personal (…login), gho_ session; a job's ghs_ is pinned in ci.mjs", async () => {
    tia = await ok("POST", "/api/users", { body: { login: `tia-${R}` } });
    repo = await ok("POST", "/api/repos", { auth: bearer(tia), body: { owner: tia.name, name: "kept" } });
    work = join(tmp, `tokens-${R}`);
    await git(tmp, "init", "-q", "-b", "main", work);
    await sh("sh", ["-c", "git config user.email t@t && git config user.name t && echo 1 > f && git add f && git commit -qm one"], work);
    await git(work, "push", "-q", url(tia.token), "HEAD:refs/heads/main");
    const p = await mint({ permissions: { contents: "read" } });
    expect(/^ghp_[A-Za-z0-9_-]{43}/.test(p.token) && p.token.endsWith(tia.name), `personal ${p.token}`);
    const s = await ok("POST", "/api/session", { auth: null, body: { name: tia.name, token: tia.token } });
    expect(/^gho_[A-Za-z0-9_-]{43}/.test(s.session) && s.session.endsWith(tia.name), `session ${s.session}`);
  });

  await check("tokens: an expired token is refused on git and the API (the exact instant: test/token-live.test.ts)", async () => {
    const at = Date.now() + 4000;
    const t = await mint({ permissions: { contents: "read", metadata: "read" }, expires_at: new Date(at).toISOString() });
    expect(Math.abs(Date.parse(t.expires_at) - at) < 1000, `expires_at echoed: ${t.expires_at}`);
    // Right after minting: well inside its life, even under a loaded gate.
    eq((await lsRemote(t.token)).code, 0, "git while live");
    eq((await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(t) })).status, 200, "API while live");
    // Well past it: no timing margin to lose.
    await new Promise((r) => setTimeout(r, Math.max(0, Date.parse(t.expires_at) - Date.now()) + 1000));
    expect((await lsRemote(t.token)).code !== 0, "git refused once expired");
    eq((await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(t) })).status, 401, "API refused once expired");
    eq((await call("POST", `${V}/user/tokens`, { auth: bearer(tia), body: { name: "x", expires_at: new Date(Date.now() - 1000).toISOString() } })).status, 422, "no minting in the past");
  });

  await check("tokens: revocation takes effect at once on git and the API", async () => {
    const t = await mint({ permissions: { contents: "read", metadata: "read" } });
    eq((await lsRemote(t.token)).code, 0, "git before");
    eq((await call("DELETE", `${V}/user/tokens/${t.id}`, { auth: bearer(tia) })).status, 204, "revoke");
    expect((await lsRemote(t.token)).code !== 0, "git refused on the next request");
    eq((await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(t) })).status, 401, "API refused on the next request");
  });

  await check("tokens: permissions hold on git fetch (no contents: no clone) as on the API; git use sets last_used_at", async () => {
    const meta = await mint({ permissions: { metadata: "read", issues: "read" } });
    expect((await sh("git", ["clone", "-q", url(meta.token), join(tmp, `tokens-meta-${R}`)], tmp)).code !== 0, "no contents:read, no clone");
    eq((await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(meta) })).status, 200, "metadata over the API");
    eq((await call("GET", `${V}/repos/${repo.full_name}/contents/f`, { auth: bearer(meta) })).status, 403, "no contents over the API either");
    const g = await mint({ permissions: { contents: "read" } });
    await git(tmp, "clone", "-q", url(g.token), join(tmp, `tokens-git-${R}`));
    const row = (await ok("GET", `${V}/user/tokens`, { auth: bearer(tia) })).find((x) => x.id === g.id);
    expect(row && row.last_used_at, `last_used_at after git use: ${JSON.stringify(row)}`);
  });
}
