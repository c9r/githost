// Forks (docs/API.md, "Forks"), with real git: a fork shares its parent's packs, clones and
// pushes like any repository, syncs from its parent through the engine, and repacks safely.
// Called from run.mjs with its helpers.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.mjs";

export async function run(t) {
  const { check, expect, eq, ok, call, git, sh, tmp, mk, bearer, remote, R } = t;
  const alice = await mk("fk-alice"); // parent's writer
  const rita = await mk("fk-rita"); // parent's reader, forks it
  const olga = await mk("fk-olga"); // outsider
  const repo = `fk-${R}`;
  const forkName = `fk-${R}-rita`;
  const fork = `${rita.name}/${forkName}`; // forks go to the forker's namespace
  const fork2 = `${alice.name}/${forkName}-2`;
  await ok("POST", "/api/repos", { body: { name: repo, writers: [alice.name], readers: [rita.name] } });
  const V = (r) => `/api/v3/repos/${r.includes("/") ? r : `acceptance/${r}`}`;
  const LOG = (r) => `/acceptance/repos/${encodeURIComponent(r)}/log`;
  const cost = (r) => Number(r.headers.get("x-githost-subrequests"));
  const work = join(tmp, "fk");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (dir, file, text, msg) => {
    writeFileSync(join(dir, file), text);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", msg);
    return git(dir, "rev-parse", "HEAD");
  };
  await commit(work, "a.txt", "a\n", "one");
  await git(work, "push", "-q", remote(repo, alice), "main");
  const c2 = await commit(work, "b.txt", "b\n".repeat(1000), "two");
  await git(work, "tag", "-a", "v1", "-m", "v1");
  await git(work, "push", "-q", remote(repo, alice), "main", "v1");

  const fsck = async (dir) => {
    const r = await sh("git", ["fsck", "--strict", "--no-dangling"], dir);
    expect(r.code === 0, `fsck: ${r.stderr}`);
  };

  // The parent's webhook hears of forks (GitHub's `fork` event, payload `forkee`).
  const hooks = await receiver("fk-secret");
  await ok("POST", `${V(repo)}/hooks`, { body: { name: "web", events: ["fork"], config: { url: hooks.url, content_type: "json", secret: "fk-secret" } } });

  await check("forks: a reader forks; outsiders can't; names must be free", async () => {
    eq((await call("POST", `${V(repo)}/forks`, { auth: bearer(olga), body: {} })).status, 404, "outsider");
    const r = await call("POST", `${V(repo)}/forks`, { auth: bearer(rita), body: { name: forkName } });
    eq(r.status, 202, `fork: ${r.text}`);
    eq([r.json.full_name, r.json.fork, r.json.parent.full_name, r.json.default_branch], [fork, true, `acceptance/${repo}`, "main"], "fork");
    // No engine call and no R2 call: nothing is copied.
    expect(cost(r) <= 10, `fork cost ${cost(r)}`);
    const d = await hooks.next((g) => g.event === "fork", "fork delivery");
    eq([d.signature, d.payload.forkee.full_name, d.payload.forkee.fork, d.payload.forkee.default_branch, d.payload.repository.full_name, d.payload.sender.login], [hooks.sign(d.body), fork, true, "main", `acceptance/${repo}`, rita.name], "fork delivery");
    eq((await call("POST", `${V(repo)}/forks`, { auth: bearer(rita), body: { name: forkName } })).json.errors?.[0]?.code, "already_exists", "taken");
    const list = await ok("GET", `${V(repo)}/forks`, { auth: bearer(alice) });
    eq(list.map((f) => [f.name, f.forked_by]), [[forkName, rita.name]], "forks list");
  });

  const fdir = join(tmp, "fk-clone");
  await check("forks: clone the fork (streamed from the parent's packs), refs and log", async () => {
    await git(tmp, "clone", "-q", remote(fork, rita), fdir);
    eq(await git(fdir, "rev-parse", "HEAD"), c2, "head");
    eq(await git(fdir, "rev-parse", "v1^{}"), c2, "tag");
    await fsck(fdir);
    const log = await ok("GET", LOG(fork));
    eq(log.map((l) => [l.agent, l.ref]), [[rita.name, "refs/heads/main"], [rita.name, "refs/tags/v1"]], "fork log");
    // The forker writes the fork; the parent's writer doesn't (fork grants are the forker's).
    const r = await sh("git", ["push", remote(fork, alice), "HEAD:refs/heads/x"], fdir);
    expect(r.code !== 0, "parent's writer pushed to the fork");
  });

  let f3;
  await check("forks: push to the fork; the parent is untouched; the fork re-clones", async () => {
    f3 = await commit(fdir, "c.txt", "c\n", "three (fork)");
    await git(fdir, "push", "-q", "origin", "main");
    eq((await ok("GET", `/api/repos/${repo}/refs`)).find((r) => r.name === "refs/heads/main").oid, c2, "parent main");
    const again = join(tmp, "fk-clone2");
    await git(tmp, "clone", "-q", remote(fork, rita), again);
    eq(await git(again, "rev-parse", "HEAD"), f3, "fork head");
    await fsck(again);
  });

  await check("forks: a fork of the fork shares packs across the network", async () => {
    const inv = (await ok("PUT", `/api/repos/${encodeURIComponent(fork)}/grants/${alice.name}`, { body: { role: "reader" } })).invitation;
    if (inv) await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, { auth: bearer(alice) });
    const r = await call("POST", `${V(fork)}/forks`, { auth: bearer(alice), body: { name: `${forkName}-2` } });
    eq(r.status, 202, `fork of fork: ${r.text}`);
    const d = join(tmp, "fk-clone3");
    await git(tmp, "clone", "-q", remote(fork2, alice), d);
    eq(await git(d, "rev-parse", "HEAD"), f3, "head");
    await fsck(d);
  });

  await check("forks: merge-upstream fast-forwards through the engine; diverged is 409", async () => {
    // The parent moves on.
    const p3 = await commit(work, "d.txt", "d\n", "three (parent)");
    await git(work, "push", "-q", remote(repo, alice), "main");
    await git(work, "push", "-q", remote(repo, alice), "main:side");
    // The fork's main has diverged (f3): refused.
    const d = await call("POST", `${V(fork)}/merge-upstream`, { auth: bearer(rita), body: { branch: "main" } });
    eq(d.status, 409, `diverged: ${d.text}`);
    // A branch the fork lacks fast-forwards from nothing; then one it has, behind.
    const s = await call("POST", `${V(fork)}/merge-upstream`, { auth: bearer(rita), body: { branch: "side" } });
    eq([s.status, s.json.merge_type], [200, "fast-forward"], `side: ${s.text}`);
    expect(cost(s) <= 11, `merge-upstream cost ${cost(s)}`);
    eq((await call("POST", `${V(fork)}/merge-upstream`, { auth: bearer(rita), body: { branch: "side" } })).json.merge_type, "none", "up to date");
    eq((await call("POST", `${V(fork)}/merge-upstream`, { auth: bearer(olga), body: { branch: "side" } })).status, 404, "outsider");
    eq((await call("POST", `${V(repo)}/merge-upstream`, { auth: bearer(alice), body: { branch: "main" } })).status, 422, "not a fork");
    // The adopted objects are the fork's own now: a fresh clone has them.
    const c = join(tmp, "fk-clone4");
    await git(tmp, "clone", "-q", "-b", "side", remote(fork, rita), c);
    eq(await git(c, "rev-parse", "HEAD"), p3, "side in the fork");
    await fsck(c);
    const log = await ok("GET", LOG(fork));
    const last = log[log.length - 1];
    eq([last.agent, last.ref, last.new], [rita.name, "refs/heads/side", p3], "attributed");
  });

  await check("forks: many pushes repack the fork (borrowed packs merged), clones stay whole", async () => {
    for (let i = 0; i < 10; i++) {
      await commit(fdir, `n${i}.txt`, `${i}\n`, `fork push ${i}`);
      await git(fdir, "push", "-q", "origin", "main");
    }
    const head = await git(fdir, "rev-parse", "HEAD");
    // The repack runs in the Repo DO's alarm; give it a moment, then clone and check.
    await new Promise((r) => setTimeout(r, 1500));
    const d = join(tmp, "fk-clone5");
    await git(tmp, "clone", "-q", remote(fork, rita), d);
    eq(await git(d, "rev-parse", "HEAD"), head, "head");
    await fsck(d);
    // And the parent still clones whole.
    const p = join(tmp, "fk-clone6");
    await git(tmp, "clone", "-q", remote(repo, alice), p);
    await fsck(p);
  });
  await hooks.close();
}
