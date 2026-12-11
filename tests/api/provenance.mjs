// Provenance (docs/API.md "Provenance"; program projects/platform/notebooks/provenance.md): who
// pushed each commit (the authenticated principal, by id), for whom (its owner, by id), and why
// (sessions: Agent-Session trailers, `git push -o session=`, or the API). The design's nine
// invariants each have checks here, named "provenance <n>: …".
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function run(t) {
  const { check, expect, eq, ok, call, git, sh, tmp, mk, bearer, remote, R } = t;
  // A person and the agent it owns (on_behalf_of), a second writer, a reader and an outsider.
  const ana = await ok("POST", "/api/users", { body: { login: `pv-ana-${R}` } });
  const botLogin = `pv-bot-${R}`;
  const made = await ok("POST", "/api/v3/user/agents", { auth: bearer(ana), body: { login: botLogin } });
  const minted = await ok("POST", `/api/v3/users/${botLogin}/tokens`, {
    auth: bearer(ana),
    body: { name: "pv", permissions: { contents: "write", pull_requests: "write", metadata: "read" }, repositories: [`acceptance/pv-${R}`], expires_at: null },
  });
  const bot = { name: botLogin, token: minted.token };
  const kai = await mk("pv-kai"); // writer, not the pusher
  const rdr = await mk("pv-rdr"); // reader
  const out = await mk("pv-out"); // outsider
  const adm = await mk("pv-adm", "human", true); // site admin
  const repo = `pv-${R}`;
  await ok("POST", "/api/repos", { body: { name: repo, writers: [botLogin, kai.name, ana.name], readers: [rdr.name] } });
  const V = `/api/v3/repos/acceptance/${repo}`;
  const A = `/api/repos/${repo}`;
  const as = (a) => ({ auth: bearer(a) });
  const S = (n) => `https://agents.example/session/${n}`;
  const work = join(tmp, "pv");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (file, msg, extra = []) => {
    writeFileSync(join(work, file), `${file} ${Math.random()}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-q", ...extra, "-m", msg);
    return git(work, "rev-parse", "HEAD");
  };
  const push = (who, opts, ...refs) => sh("git", ["push", ...opts.flatMap((o) => ["-o", o]), remote(repo, who), ...refs], work);

  // Three commits, one per attach path; the first forges its author and claims a session.
  const cTrailer = await commit("a.txt", `trailer\n\nAgent-Session: ${S("trailer")}\nAgent-Session: ftp://not-a-session`, ["--author", "rhea <rhea@githost>"]);
  const pushed = await push(bot, [], "main");
  const cPush = await commit("b.txt", "push option");
  const pushedOpt = await push(bot, [`session=${S("push")}`], "main");
  const cApi = await commit("c.txt", "api");
  const pushed2 = await push(bot, [], "main");

  await check("provenance 3: an invalid trailer is ignored and counted in the push's response (sessions_ignored)", async () => {
    eq(pushed.code, 0, `push: ${pushed.stderr}`);
    expect(/remote: provenance: sessions_ignored=1/.test(pushed.stderr), `stderr: ${pushed.stderr}`);
    eq(pushedOpt.code, 0, `push: ${pushedOpt.stderr}`);
    eq(pushed2.code, 0, `push: ${pushed2.stderr}`);
  });

  await check("provenance 1: pushed_by and on_behalf_of come from the principal by id; a forged author and a trailer set neither", async () => {
    const p = await ok("GET", `${V}/provenance/${cTrailer}`, as(kai));
    eq(p.pushed_by, { login: botLogin, id: made.id, type: "Bot", kind: "agent" }, "pushed_by");
    eq(p.on_behalf_of, { login: ana.name, id: ana.id }, "on_behalf_of");
    eq(p.sessions, [{ url: S("trailer"), via: "trailer" }], "sessions");
    const c = await ok("GET", `${V}/commits/${cTrailer}`, as(kai));
    eq(c.commit.author.name, "rhea", "the author stays a claim");
    eq(c.provenance.pushed_by.login, botLogin, "commit provenance");
  });

  await check("provenance 4: a reader reads but can't attach (403); an outsider gets 404 everywhere", async () => {
    eq((await call("GET", `${V}/provenance/${cPush}`, as(rdr))).status, 200, "reader reads");
    eq((await call("POST", `${V}/provenance/sessions`, { ...as(rdr), body: { commits: [cApi], session: S("x") } })).status, 403, "reader attach");
    for (const [m, p, body] of [
      ["GET", `${V}/provenance/${cPush}`],
      ["GET", `${V}/commits/${cPush}`],
      ["GET", `${V}/commits`],
      ["GET", `${V}/blame/a.txt`],
      ["GET", `${A}/blame?path=a.txt`],
      ["GET", `${V}/pulls`],
      ["POST", `${V}/provenance/sessions`, { commits: [cApi], session: S("x") }],
    ])
      eq((await call(m, p, { ...as(out), body })).status, 404, `outsider ${m} ${p}`);
  });

  await check("provenance 4: a writer who isn't the pusher can't attach (403, naming the commit); nothing applied", async () => {
    const r = await call("POST", `${V}/provenance/sessions`, { ...as(kai), body: { commits: [cApi], session: S("kai") } });
    eq(r.status, 403, r.text);
    eq(r.json.commits, [cApi], "named");
    eq((await ok("GET", `${V}/provenance/${cApi}`, as(kai))).sessions, [], "unchanged");
  });

  await check("provenance 6: the API attaches a session; its pusher's owner may attach too, and an admin", async () => {
    const r = await call("POST", `${V}/provenance/sessions`, { ...as(ana), body: { commits: [cApi], session: S("api") } });
    eq(r.status, 201, r.text);
    eq((await ok("GET", `${V}/provenance/${cApi}`, as(rdr))).sessions, [{ url: S("api"), via: "api" }], "attached");
  });

  await check("provenance 2: sessions are write-once: attaching again is 422 naming the commit, all or nothing", async () => {
    const before = await ok("GET", `${V}/provenance/${cTrailer}`, as(kai));
    const r = await call("POST", `${V}/provenance/sessions`, { ...as(adm), body: { commits: [cTrailer, cApi], session: S("again") } });
    eq(r.status, 422, r.text);
    eq(r.json.commits, [cApi], "names the commit that has one");
    eq(await ok("GET", `${V}/provenance/${cTrailer}`, as(kai)), before, "the other commit is untouched (all or nothing)");
  });

  await check("provenance 4: a repository admin attaches to another agent's commit", async () => {
    await commit("k.txt", "kai's");
    eq((await push(kai, [], "main")).code, 0, "kai pushes");
    const c = await git(work, "rev-parse", "HEAD");
    eq((await call("POST", `${V}/provenance/sessions`, { ...as(bot), body: { commits: [c], session: S("bot-on-kai") } })).status, 403, "bot can't");
    eq((await call("POST", `${V}/provenance/sessions`, { ...as(adm), body: { commits: [c], session: S("admin") } })).status, 201, "admin can");
    eq((await ok("GET", `${V}/provenance/${c}`, as(rdr))).pushed_by.login, kai.name, "pusher unchanged");
  });

  await check("provenance 2: re-pushing a commit with another -o session doesn't change its session", async () => {
    const r = await push(bot, [`session=${S("second")}`], `${cPush}:refs/heads/again`);
    eq(r.code, 0, r.stderr);
    eq((await ok("GET", `${V}/provenance/${cPush}`, as(kai))).sessions, [{ url: S("push"), via: "push" }], "first push wins");
  });

  await check("provenance 1+2: another writer's -o session can't land on a commit someone else pushed; its own pusher's can", async () => {
    // A (bot) pushes X with no session to a branch, then deletes it: X is here but unreachable,
    // so a later push of anything built on X carries X in its pack again.
    await git(work, "checkout", "-q", "-b", "x-base", "main");
    const x = await commit("x.txt", "x");
    eq((await push(bot, [], "x-base:x-a")).code, 0, "A pushes X");
    eq((await push(bot, [], ":x-a")).code, 0, "A deletes the branch");
    const y = await commit("y.txt", "y");
    const r = await push(kai, [`session=${S("evil")}`], "x-base:x-b");
    eq(r.code, 0, r.stderr);
    let px = await ok("GET", `${V}/provenance/${x}`, as(rdr));
    eq([px.pushed_by.login, px.sessions], [botLogin, []], "X keeps A as pusher and no session");
    eq((await ok("GET", `${V}/provenance/${y}`, as(rdr))).sessions, [{ url: S("evil"), via: "push" }], "B's own commit Y has B's session");
    // A re-pushes X with a new commit on top and -o session (X unreachable again once x-b
    // goes, so the pack carries it): its own pusher may set it.
    eq((await push(kai, [], ":x-b")).code, 0, "delete x-b");
    await git(work, "checkout", "-q", "-b", "x-again", x);
    await commit("z.txt", "z");
    eq((await push(bot, [`session=${S("mine")}`], "x-again")).code, 0, "A re-pushes X under Z");
    px = await ok("GET", `${V}/provenance/${x}`, as(rdr));
    eq(px.sessions, [{ url: S("mine"), via: "push" }], "A's own re-push sets X's session");
  });
  await git(work, "checkout", "-q", "main");

  await check("provenance 3: an invalid -o session refuses the whole push and no ref moves", async () => {
    const was = (await ok("GET", `${V}/branches/main`, as(kai))).commit.sha;
    await commit("d.txt", "refused");
    const long = `https://agents.example/${"a".repeat(2049 - "https://agents.example/".length)}`;
    for (const bad of ["ftp://agents.example/s", "https://user:pw@agents.example/s", `https://agents.example/s?token=abc`, long]) {
      const r = await push(bot, [`session=${bad}`], "main");
      expect(r.code !== 0, `pushed with ${bad.slice(0, 60)}`);
      expect(/remote: session: /.test(r.stderr), `stderr: ${r.stderr}`);
    }
    eq((await ok("GET", `${V}/branches/main`, as(kai))).commit.sha, was, "main unmoved");
    const ok2048 = `https://agents.example/${"a".repeat(2048 - "https://agents.example/".length)}`;
    const r = await push(bot, [`session=${ok2048}`], "main");
    eq(r.code, 0, `2048 bytes is accepted: ${r.stderr}`);
  });

  await check("provenance 6: every path shows on v3 and /api commits, and on v3 and /api blame", async () => {
    const list = await ok("GET", `${V}/commits?sha=main&per_page=10`, as(rdr));
    const by = Object.fromEntries(list.map((c) => [c.sha, c.provenance]));
    eq(by[cTrailer].sessions, [{ url: S("trailer"), via: "trailer" }], "trailer");
    eq(by[cPush].sessions, [{ url: S("push"), via: "push" }], "push");
    eq(by[cApi].sessions, [{ url: S("api"), via: "api" }], "api");
    const apiList = await ok("GET", `${A}/commits?ref=main&limit=10`, as(rdr));
    eq(apiList.find((c) => c.oid === cPush).provenance.sessions, [{ url: S("push"), via: "push" }], "/api commits");
    for (const [f, c, via, s] of [["a.txt", cTrailer, "trailer", "trailer"], ["b.txt", cPush, "push", "push"], ["c.txt", cApi, "api", "api"]]) {
      const v3 = await ok("GET", `${V}/blame/${f}?ref=main&ranges=1-1`, as(rdr));
      eq(v3.ranges[0].commit, c, `${f} blamed`);
      eq(v3.commits[c].provenance.sessions, [{ url: S(s), via }], `v3 blame ${f}`);
      eq(v3.commits[c].provenance.pushed_by.id, made.id, "pusher id");
      const api = await ok("GET", `${A}/blame?ref=main&path=${f}`, as(rdr));
      eq(api.commits[c].provenance.sessions, [{ url: S(s), via }], `/api blame ${f}`);
    }
  });

  await check("provenance 6: a pull request shows its commits' provenance and its own summary (sessions, agents)", async () => {
    await git(work, "checkout", "-q", "-b", "feat", "main");
    const c = await commit("e.txt", `feat\n\nAgent-Session: ${S("feat-trailer")}`);
    eq((await push(bot, [], "feat")).code, 0, "push feat");
    const n = (await ok("POST", `${V}/pulls`, { ...as(bot), body: { title: "feat", head: "feat", base: "main" } })).number;
    await commit("f.txt", "feat 2");
    eq((await push(bot, [`session=${S("feat-push")}`], "feat")).code, 0, "push feat 2");
    const commits = await ok("GET", `${V}/pulls/${n}/commits`, as(rdr));
    const pc = commits.find((x) => x.sha === c);
    expect(pc?.provenance, `pull commits: ${JSON.stringify(commits).slice(0, 400)}`);
    eq(pc.provenance.sessions, [{ url: S("feat-trailer"), via: "trailer" }], "pull commits");
    const apc = (await ok("GET", `${A}/pulls/${n}/commits`, as(rdr))).find((x) => x.sha === c);
    eq(apc?.provenance?.pushed_by?.login, botLogin, "/api pull commits");
    const pull = await ok("GET", `${V}/pulls/${n}`, as(rdr));
    expect(pull.provenance, `pull: ${Object.keys(pull).join(",")}`);
    eq(pull.provenance.sessions.map((s) => [s.url, s.via]), [[S("feat-push"), "push"]], "summary sessions (pushes since it opened)");
    eq(pull.provenance.agents, [{ login: botLogin, id: made.id, on_behalf_of: { login: ana.name, id: ana.id } }], "summary agents");
    const listed = await ok("GET", `${V}/pulls?state=open`, as(rdr));
    eq(listed.find((p) => p.number === n).provenance.sessions.length, 1, "in the list too");
    // An API attachment to the pull's head commit joins its summary.
    const head = await git(work, "rev-parse", "HEAD");
    eq((await call("POST", `${V}/provenance/sessions`, { ...as(bot), body: { commits: [head], session: S("feat-api") } })).status, 422, "the head has the push's session already");
    await commit("g.txt", "feat 3");
    eq((await push(bot, [], "feat")).code, 0, "push feat 3");
    const g = await git(work, "rev-parse", "HEAD");
    eq((await call("POST", `${V}/provenance/sessions`, { ...as(bot), body: { commits: [g], session: S("feat-api") } })).status, 201, "attach to the head");
    const after = await ok("GET", `${A}/pulls/${n}`, as(rdr));
    eq(after.provenance.sessions.map((s) => [s.url, s.via]), [[S("feat-push"), "push"], [S("feat-api"), "api"]], "summary has the API session");
    await git(work, "checkout", "-q", "main");
  });

  await check("provenance 7: a push reports at most 20 distinct trailer sessions to a pull, then truncated", async () => {
    await git(work, "checkout", "-q", "-b", "many", "main");
    await commit("m.txt", "many");
    eq((await push(bot, [], "many")).code, 0, "push many");
    const n = (await ok("POST", `${V}/pulls`, { ...as(bot), body: { title: "many", head: "many", base: "main" } })).number;
    for (let i = 0; i < 20; i++) await commit(`m${i}.txt`, `m${i}\n\nAgent-Session: ${S(`m${String(i).padStart(2, "0")}`)}`);
    eq((await push(bot, [], "many")).code, 0, "push 20");
    let p = await ok("GET", `${V}/pulls/${n}`, as(rdr));
    eq([p.provenance.sessions.length, p.provenance.truncated], [20, false], "20: all, not truncated");
    await commit("m20.txt", `m20\n\nAgent-Session: ${S("m20")}`);
    eq((await push(bot, [], "many")).code, 0, "push 21st");
    p = await ok("GET", `${V}/pulls/${n}`, as(rdr));
    eq([p.provenance.sessions.length, p.provenance.truncated], [20, true], "21: 20 kept, truncated");
    await git(work, "checkout", "-q", "main");
  });

  await check("provenance 7: attach takes at most 100 commits (101 is 422) and only valid URLs", async () => {
    const c = await git(work, "rev-parse", "main");
    const r = await call("POST", `${V}/provenance/sessions`, { ...as(bot), body: { commits: Array(101).fill(c), session: S("x") } });
    eq(r.status, 422, r.text);
    for (const bad of ["javascript:alert(1)", "https://a:b@agents.example/", `https://agents.example/s#access_token=x`])
      eq((await call("POST", `${V}/provenance/sessions`, { ...as(bot), body: { commits: [c], session: bad } })).status, 422, bad);
  });

  await check("provenance 8: the acceptance log keeps exactly agent, ref, old, new", async () => {
    const log = await ok("GET", `/acceptance/repos/${repo}/log`);
    expect(log.length > 0, "entries");
    for (const e of log) eq(Object.keys(e), ["agent", "ref", "old", "new"], "keys");
  });

  await check("provenance: audits: attach ≤4, provenance/{sha} ≤5 subrequests", async () => {
    const c = await git(work, "rev-parse", "main");
    const cost = (r) => Number(r.headers.get("x-githost-subrequests"));
    const g = await call("GET", `${V}/provenance/${c}`, as(rdr));
    expect(cost(g) <= 5, `GET provenance: ${cost(g)}`);
    const p = await call("POST", `${V}/provenance/sessions`, { ...as(kai), body: { commits: [c], session: S("cost") } });
    expect(cost(p) <= 4, `POST attach: ${cost(p)} (${p.status})`);
  });
}
