// The /api/v3 router and platform's endpoints (docs/API.md, "REST API v3"), driven by real
// GitHub clients: @octokit/rest with baseUrl <host>/api/v3, and the `gh` CLI (`gh api`).
// Run from run.mjs.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { arch, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { Octokit } from "@octokit/rest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const GH_VERSION = "2.106.1";

function run(cmd, args, env = {}) {
  return new Promise((resolve) =>
    execFile(cmd, args, { env: { ...process.env, ...env }, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

/**
 * A `gh` binary: $GH_BIN, else `gh` on PATH, else GitHub's release download of GH_VERSION into
 * node_modules/.cache (checksum verified). null if none can be had (the gh checks then skip).
 */
async function findGh() {
  if (process.env.GH_BIN) return existsSync(process.env.GH_BIN) ? process.env.GH_BIN : null;
  const onPath = await run("gh", ["--version"]);
  if (onPath.code === 0) return "gh";
  const os = platform() === "darwin" ? "macOS" : platform() === "linux" ? "linux" : null;
  const cpu = arch() === "arm64" ? "arm64" : arch() === "x64" ? "amd64" : null;
  if (!os || !cpu) return null;
  const name = `gh_${GH_VERSION}_${os}_${cpu}`;
  const dir = join(root, "node_modules/.cache/githost-gh", GH_VERSION);
  const bin = join(dir, name, "bin/gh");
  if (existsSync(bin)) return bin;
  const ext = os === "macOS" ? "zip" : "tar.gz";
  const base = `https://github.com/cli/cli/releases/download/v${GH_VERSION}`;
  try {
    const [archive, sums] = await Promise.all([
      fetch(`${base}/${name}.${ext}`).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${r.status}`)))),
      fetch(`${base}/gh_${GH_VERSION}_checksums.txt`).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${r.status}`)))),
    ]);
    const want = sums.split("\n").find((l) => l.endsWith(`${name}.${ext}`))?.split(/\s+/)[0];
    const got = createHash("sha256").update(Buffer.from(archive)).digest("hex");
    if (!want || want !== got) throw new Error("checksum mismatch");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.${ext}`);
    writeFileSync(file, Buffer.from(archive));
    const x = ext === "zip" ? await run("unzip", ["-q", "-o", file, "-d", dir]) : await run("tar", ["-xzf", file, "-C", dir]);
    rmSync(file, { force: true });
    if (x.code) throw new Error(x.stderr);
    chmodSync(bin, 0o755);
    return bin;
  } catch (e) {
    console.log(`note: no gh binary (${e.message}); the gh checks are skipped`);
    return null;
  }
}

export async function v3Checks(t) {
  const { BASE, call, ok, check, expect, eq, mk, R: stamp, TOKEN } = t;
  const R = `v3${stamp}`;
  const alice = await mk("v3-alice"); // writer
  const rita = await mk("v3-rita"); // reader
  const olga = await mk("v3-olga"); // outsider
  await ok("POST", "/api/repos", { body: { name: R, writers: [alice.name], readers: [rita.name] } });
  const baseUrl = `${BASE}/api/v3`;
  const kit = (token) => new Octokit({ baseUrl, ...(token ? { auth: token } : {}), log: { debug() {}, info() {}, warn() {}, error() {} } });
  const asAlice = kit(alice.token);
  const asRita = kit(rita.token);
  const asOlga = kit(olga.token);
  const asAdmin = kit(TOKEN);
  const status = async (p) => {
    try {
      return (await p).status;
    } catch (e) {
      return e.status ?? `error ${e.message}`;
    }
  };

  await check("v3: octokit users.getAuthenticated is the token's agent, a Bot", async () => {
    const { data } = await asAlice.rest.users.getAuthenticated();
    eq([data.login, data.type, data.site_admin], [alice.name, "Bot", false], "user");
    expect(data.url === `${baseUrl}/users/${alice.name}`, `url ${data.url}`);
    const admin = (await asAdmin.rest.users.getAuthenticated()).data;
    eq([admin.login, admin.site_admin], ["admin", true], "admin");
  });

  await check("v3: GET /user refuses anonymous (401) and bad tokens (401 Bad credentials)", async () => {
    eq(await status(kit(null).rest.users.getAuthenticated()), 401, "anonymous");
    const r = await call("GET", "/api/v3/user", { auth: "Bearer nope" });
    eq([r.status, r.json?.message], [401, "Bad credentials"], "bad token");
    expect(typeof r.json?.documentation_url === "string", "documentation_url");
  });

  await check("v3: octokit repos.get answers GitHub's repository with the viewer's permissions", async () => {
    const { data } = await asAlice.rest.repos.get({ owner: "acceptance", repo: R });
    eq([data.full_name, data.name, data.private, data.visibility, data.owner.login, data.owner.type], [`acceptance/${R}`, R, true, "private", "acceptance", "Organization"], "repo");
    eq(data.permissions, { admin: false, maintain: false, push: true, triage: true, pull: true }, "writer permissions");
    eq(data.clone_url, `${BASE}/${R}.git`, "clone_url");
    expect(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(data.created_at), `created_at ${data.created_at}`);
    eq((await asRita.rest.repos.get({ owner: "acceptance", repo: R })).data.permissions, { admin: false, maintain: false, push: false, triage: false, pull: true }, "reader permissions");
    eq((await asAdmin.rest.repos.get({ owner: "acceptance", repo: R })).data.permissions.admin, true, "admin");
  });

  await check("v3: outsiders get 404 for a private repository, anonymous callers 401", async () => {
    eq(await status(asOlga.rest.repos.get({ owner: "acceptance", repo: R })), 404, "outsider");
    eq(await status(asOlga.rest.repos.get({ owner: "nobody", repo: R })), 404, "unknown owner");
    eq(await status(kit(null).rest.repos.get({ owner: "acceptance", repo: R })), 401, "anonymous");
    const r = await call("GET", `/api/v3/repos/acceptance/${R}`, { auth: `Bearer ${olga.token}` });
    eq(r.json?.message, "Not Found", "message");
  });

  await check("v3: CI and search routes go through the router (readers read, can't write)", async () => {
    eq(await status(asRita.rest.actions.listWorkflowRunsForRepo({ owner: "acceptance", repo: R })), 200, "reader lists runs");
    const w = await call("POST", `/api/v3/repos/acceptance/${R}/statuses/${"a".repeat(40)}`, { auth: `Bearer ${rita.token}`, body: { state: "success", context: "x" } });
    eq(w.status, 403, "reader can't write a status");
    expect(w.json?.message && w.json?.documentation_url, `shape ${w.text}`);
    eq(await status(asOlga.rest.actions.listWorkflowRunsForRepo({ owner: "acceptance", repo: R })), 404, "outsider");
    eq(await status(asRita.rest.actions.listRepoSecrets({ owner: "acceptance", repo: R })), 403, "secrets need write");
    const s = await call("GET", `/api/v3/search/code?q=hello+repo:acceptance/${R}`, { auth: `Bearer ${alice.token}` });
    expect(s.status === 200 || s.status === 422, `search ${s.status} ${s.text}`);
  });

  await check("v3: unknown paths 404 and wrong methods 405, GitHub-shaped", async () => {
    const r = await call("GET", "/api/v3/no/such/thing", { auth: `Bearer ${alice.token}` });
    eq([r.status, r.json?.message], [404, "Not Found"], "404");
    const m = await call("DELETE", "/api/v3/user", { auth: `Bearer ${alice.token}` });
    eq(m.status, 405, "405");
    expect(m.headers.get("allow")?.includes("GET"), "allow header");
  });

  // gh: `gh api` with a full http:// URL (gh forces https for GH_HOST's relative paths; see
  // docs/API.md, "Using gh") and the token from GH_ENTERPRISE_TOKEN for that host.
  const gh = await findGh();
  if (!gh) return;
  const host = new URL(BASE).host;
  const ghEnv = (token) => ({ GH_HOST: host, GH_ENTERPRISE_TOKEN: token, GH_CONFIG_DIR: join(t.tmp, "gh-config"), GH_NO_UPDATE_NOTIFIER: "1", GH_PROMPT_DISABLED: "1", NO_COLOR: "1" });
  const ghApi = (token, ...args) => run(gh, ["api", ...args], ghEnv(token));

  await check("v3: gh api user (GH_HOST + GH_ENTERPRISE_TOKEN, full http URL)", async () => {
    const r = await ghApi(alice.token, `${baseUrl}/user`, "--jq", ".login");
    eq([r.code, r.stdout.trim()], [0, alice.name], `gh api user (${r.stderr.trim()})`);
  });

  await check("v3: gh api repos/acceptance/<repo>, and gh's error for an outsider", async () => {
    const r = await ghApi(alice.token, `${baseUrl}/repos/acceptance/${R}`, "--jq", ".permissions.push");
    eq([r.code, r.stdout.trim()], [0, "true"], `push (${r.stderr.trim()})`);
    const o = await ghApi(olga.token, `${baseUrl}/repos/acceptance/${R}`);
    expect(o.code !== 0 && /Not Found \(HTTP 404\)/.test(o.stderr), `outsider: ${o.code} ${o.stderr}`);
  });
}
