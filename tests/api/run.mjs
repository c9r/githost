#!/usr/bin/env node
// End-to-end tests of the JSON API (docs/API.md) with real git clients.
//   PORT=8790 ACCEPTANCE_TOKEN=t node tests/api/run.mjs [--serve]
// Node built-ins only. Exit status 0 iff every check passes.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { startFakeRunner } from "./fake-runner.mjs";
import { ciChecks } from "./ci.mjs";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";

const PORT = Number(process.env.PORT || 8790);
const TOKEN = process.env.ACCEPTANCE_TOKEN || "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-api-"));
let failures = 0;

async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}
const expect = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq = (a, b, what) => expect(JSON.stringify(a) === JSON.stringify(b), `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

function sh(cmd, args, cwd) {
  return new Promise((resolve) =>
    execFile(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@x" } }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}
async function git(cwd, ...args) {
  const r = await sh("git", args, cwd);
  if (r.code) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

async function call(method, path, { auth = `Bearer ${TOKEN}`, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(auth ? { authorization: auth } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}
async function ok(method, path, opts) {
  const r = await call(method, path, opts);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${r.text}`);
  return r.json;
}
// Cross-repository views (/api/events, /api/repos, /api/reviews) read the index, which queues
// feed after the write returns: poll until it has caught up (MODEL.md §5; lag is reported).
const lags = {};
async function until(f, okf, what = "index") {
  const t = Date.now();
  for (;;) {
    const v = await f();
    if (okf(v)) {
      (lags[what] ??= []).push(Date.now() - t);
      return v;
    }
    if (Date.now() - t > 15_000) throw new Error(`${what}: not caught up after 15 s: ${JSON.stringify(v).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const basic = (a) => `Basic ${btoa(`${a.name}:${a.token}`)}`;
const bearer = (a) => `Bearer ${a.token}`;
const remote = (repo, a) => `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${repo}.git`;

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["acceptance:serve"], { cwd: root, env: { ...process.env, PORT: String(PORT), ACCEPTANCE_TOKEN: TOKEN, HOOK_BACKOFF: "1,1,1,1,1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stderr.pipe(log);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) (clearTimeout(t), resolve());
    });
    child.on("exit", (c) => reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)));
  });
  return child;
}

async function main() {
  // CI: a fake runner at RUNNER_URL (serve passes it to the gateway); ci.mjs plays its side.
  const runner = await startFakeRunner();
  process.env.RUNNER_URL = runner.url;
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `api${Date.now().toString(36)}`;
  const mk = (name, kind = "agent", admin = false) => ok("POST", "/api/principals", { body: { name: `${name}-${R}`, kind, admin } });
  const alice = await mk("alice"); // writer, unscoped
  const bob = await mk("bob"); // writer scoped to refs/heads/bob/**
  const rita = await mk("rita"); // reader
  const olga = await mk("olga"); // outsider
  const hana = await mk("hana", "human", true); // admin human
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [alice.name, { name: bob.name, refs: ["refs/heads/bob/**"] }], readers: [rita.name], protected: ["main"] },
  });
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  const c1 = await git(work, "rev-parse", "HEAD");

  await check("protected branch refuses a direct push", async () => {
    const r = await sh("git", ["push", remote(R, alice), "main"], work);
    expect(r.code !== 0 && /protected/.test(r.stderr), `expected refusal, got ${r.code} ${r.stderr}`);
  });
  if (server && process.env.GITHOST_DEV_CLOCK !== "1")
    await check("the demo seed's clock is off unless serve was asked for it", async () => {
      const r = await call("PUT", "/api/dev/clock", { body: { at: "2020-01-01T00:00:00Z" } });
      expect(r.status === 404, `PUT /api/dev/clock: ${r.status} ${r.text}`);
    });
  let rid;
  await check("push to refs/for/main opens a review, no refs/for ref", async () => {
    await git(work, "push", "-q", "-o", "title=Add a", remote(R, alice), "HEAD:refs/for/main");
    const reviews = await ok("GET", `/api/repos/${R}/reviews`, { auth: bearer(rita) });
    eq(reviews.length, 1, "reviews");
    rid = reviews[0].id;
    eq([reviews[0].title, reviews[0].state, reviews[0].head, reviews[0].author], ["Add a", "open", c1, alice.name], "review");
    const refs = await ok("GET", `/api/repos/${R}/refs`, { auth: basic(alice) });
    eq(refs.map((r) => r.name), [`refs/reviews/${rid}`], "refs");
  });
  await check("author cannot approve; reader cannot; scoped writer cannot judge main", async () => {
    for (const a of [alice, rita, bob]) {
      const r = await call("POST", `/api/repos/${R}/reviews/${rid}/verdicts`, { auth: bearer(a), body: { verdict: "approve" } });
      eq(r.status, 403, `${a.name} verdict`);
    }
  });
  await check("reader comments; feed shows it to the author", async () => {
    await ok("POST", `/api/repos/${R}/reviews/${rid}/comments`, { auth: bearer(rita), body: { body: "please add b", path: "a.txt", line: 2 } });
    const f = await until(() => ok("GET", `/api/events?types=review.commented`, { auth: bearer(alice) }), (f) => f.events.some((x) => x.repo === R));
    const e = f.events.find((x) => x.repo === R);
    expect(e && e.body === "please add b" && e.agent === rita.name && e.review === rid, `event ${JSON.stringify(f)}`);
  });
  let sess;
  await check("human signs in with a session cookie", async () => {
    const s = await ok("POST", "/api/session", { auth: null, body: { name: hana.name, token: hana.token } });
    sess = s.session;
    expect(/githost_session=/.test((await call("POST", "/api/session", { auth: null, body: { name: hana.name, token: hana.token } })).headers.get("set-cookie")), "cookie");
    eq((await ok("GET", "/api/me", { auth: null, headers: { cookie: `githost_session=${sess}` } })).kind, "human", "me");
    const csrf = await call("POST", `/api/repos/${R}/reviews/${rid}/comments`, { auth: null, headers: { cookie: `githost_session=${sess}`, origin: "http://evil.example" }, body: { body: "x" } });
    eq(csrf.status, 403, "cross-site cookie post");
  });
  await check("human approves and merges (fast-forward), attributed to them", async () => {
    const h = { cookie: `githost_session=${sess}` };
    await ok("POST", `/api/repos/${R}/reviews/${rid}/verdicts`, { auth: null, headers: h, body: { verdict: "approve" } });
    const m = await ok("POST", `/api/repos/${R}/reviews/${rid}/merge`, { auth: null, headers: h, body: {} });
    eq([m.method, m.mergedOid, m.review.state], ["fast-forward", c1, "merged"], "merge");
    const log = await ok("GET", `/acceptance/repos/${R}/log`);
    const last = log[log.length - 1];
    eq([last.agent, last.ref, last.new], [hana.name, "refs/heads/main", c1], "log");
  });
  await check("scoped writer: own namespace ok, elsewhere refused", async () => {
    const r1 = await sh("git", ["push", remote(R, bob), "HEAD:refs/heads/bob/x"], work);
    eq(r1.code, 0, `bob/x ${r1.stderr}`);
    const r2 = await sh("git", ["push", remote(R, bob), "HEAD:refs/heads/other"], work);
    expect(r2.code !== 0 && /not permitted/.test(r2.stderr), `other: ${r2.stderr}`);
  });
  await check("outsider sees nothing", async () => {
    eq((await call("GET", `/api/repos/${R}`, { auth: bearer(olga) })).status, 404, "repo");
    eq((await ok("GET", `/api/repos`, { auth: bearer(olga) })).length, 0, "list");
    eq((await ok("GET", `/api/events?repo=${R}`, { auth: bearer(olga) })).events.length, 0, "events");
  });
  await check("read API: tree, blob, raw, commits, compare", async () => {
    const t = await ok("GET", `/api/repos/${R}/tree?ref=main`, { auth: bearer(rita) });
    eq(t.entries.map((e) => [e.name, e.type, e.size]), [["a.txt", "blob", 14]], "tree");
    const b = await ok("GET", `/api/repos/${R}/blob?ref=main&path=a.txt`, { auth: bearer(rita) });
    eq([b.content, b.binary], ["one\ntwo\nthree\n", false], "blob");
    const raw = await call("GET", `/api/repos/${R}/raw?ref=${c1}&path=a.txt`, { auth: bearer(rita) });
    eq(raw.text, "one\ntwo\nthree\n", "raw");
    const cs = await ok("GET", `/api/repos/${R}/commits?ref=main`, { auth: bearer(rita) });
    eq([cs.length, cs[0].oid, cs[0].pushedBy?.agent], [1, c1, alice.name], "commits");
    const c = await ok("GET", `/api/repos/${R}/commits/${c1}`, { auth: bearer(rita) });
    eq([c.files[0].path, c.files[0].status, c.files[0].additions], ["a.txt", "added", 3], "commit diff");
    eq((await call("GET", `/api/repos/${R}/blob?ref=main&path=nope`, { auth: bearer(rita) })).status, 404, "missing file");
  });
  // Diverge: main gets a change on line 1 (via review), a second review edits line 3 → clean merge.
  const other = join(tmp, "o");
  await git(tmp, "clone", "-q", remote(R, alice), other);
  await check("diverged review merges with a merge commit", async () => {
    writeFileSync(join(work, "a.txt"), "ONE\ntwo\nthree\n");
    await git(work, "commit", "-qam", "upper one");
    await git(work, "push", "-q", "-o", "topic=t1", remote(R, alice), "HEAD:refs/for/main");
    writeFileSync(join(other, "a.txt"), "one\ntwo\nTHREE\n");
    writeFileSync(join(other, "b.txt"), "new\n");
    await git(other, "add", ".");
    await git(other, "commit", "-qm", "upper three");
    await git(other, "push", "-q", "-o", "topic=t2", remote(R, alice), "HEAD:refs/for/main");
    const open = await ok("GET", `/api/repos/${R}/reviews?state=open`, { auth: bearer(alice) });
    eq(open.length, 2, "two open reviews");
    for (const r of open.sort((x, y) => x.id - y.id)) {
      await ok("POST", `/api/repos/${R}/reviews/${r.id}/verdicts`, { body: { verdict: "approve" } });
      const m = await ok("POST", `/api/repos/${R}/reviews/${r.id}/merge`, { body: {} });
      expect(m.review.state === "merged", "merged");
    }
    await git(other, "pull", "-q", "--no-rebase", remote(R, alice), "main");
    eq((await git(other, "show", "HEAD:a.txt")), "ONE\ntwo\nTHREE", "merged content");
    eq((await git(other, "log", "-1", "--format=%an %P")).split(" ").length, 3, "merge commit with two parents");
  });
  await check("conflicting review reports conflicts", async () => {
    writeFileSync(join(work, "a.txt"), "ONE\ntwo\ntres\n");
    await git(work, "commit", "-qam", "conflict");
    await git(work, "push", "-q", "-o", "topic=t3", remote(R, alice), "HEAD:refs/for/main");
    const open = await ok("GET", `/api/repos/${R}/reviews?state=open`, { auth: bearer(alice) });
    const id = open[0].id;
    const detail = await ok("GET", `/api/repos/${R}/reviews/${id}`, { auth: bearer(alice) });
    eq([detail.mergeable, detail.conflicts], ["conflict", ["a.txt"]], "mergeable");
    await ok("POST", `/api/repos/${R}/reviews/${id}/verdicts`, { body: { verdict: "approve" } });
    const m = await call("POST", `/api/repos/${R}/reviews/${id}/merge`, { body: {} });
    eq([m.status, m.json.conflicts], [409, ["a.txt"]], "merge conflict");
  });
  await check("re-push updates the review and resets approval", async () => {
    await git(work, "fetch", "-q", remote(R, alice), "main");
    await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
    writeFileSync(join(work, "a.txt"), "ONE\ntwo\nTHREE\nfour\n");
    await git(work, "commit", "-qam", "resolved");
    await git(work, "push", "-q", "-o", "topic=t3", remote(R, alice), "HEAD:refs/for/main");
    const open = await ok("GET", `/api/repos/${R}/reviews?state=open`, { auth: bearer(alice) });
    eq([open.length, open[0].revision], [1, 2], "updated review");
  });
  await check("events: cursor pagination and long-poll", async () => {
    const want = ["ref.updated", "review.opened", "review.updated", "review.commented", "review.verdict", "review.merged"];
    const all = await until(() => ok("GET", `/api/repos/${R}/events?limit=1000`, { auth: bearer(rita) }), (a) => want.every((t) => a.events.some((e) => e.type === t)));
    const types = new Set(all.events.map((e) => e.type));
    for (const t of ["ref.updated", "review.opened", "review.updated", "review.commented", "review.verdict", "review.merged"]) expect(types.has(t), `missing ${t}`);
    const page = await ok("GET", `/api/repos/${R}/events?limit=2`, { auth: bearer(rita) });
    const next = await ok("GET", `/api/repos/${R}/events?limit=2&after=${page.cursor}`, { auth: bearer(rita) });
    eq(next.events[0].id, all.events[2].id, "page 2");
    const t0 = Date.now();
    const waiting = ok("GET", `/api/events?after=${all.cursor}&wait=10`, { auth: bearer(rita) });
    await new Promise((r) => setTimeout(r, 500));
    await ok("POST", `/api/repos/${R}/reviews/${all.events.find((e) => e.review).review}/comments`, { auth: bearer(alice), body: { body: "ping" } });
    const w = await waiting;
    expect(w.events.length >= 1 && w.events[0].body === "ping" && Date.now() - t0 < 9000, `long-poll ${JSON.stringify(w)}`);
    const act = await ok("GET", `/api/agents/${rita.name}/activity`, { auth: bearer(alice) });
    expect(act.events.length && act.events.every((e) => e.agent === rita.name), "activity");
  });
  await check("webhooks: ping, signed push, 5xx retried with the same delivery id, log, redeliver", async () => {
    // A loopback receiver: answers 500 to the first push, 200 to everything else.
    const got = [];
    let failed = false;
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const fail = req.headers["x-github-event"] === "push" && !failed;
        if (fail) failed = true;
        got.push({ headers: req.headers, body, status: fail ? 500 : 200 });
        res.writeHead(fail ? 500 : 200, { "content-type": "text/plain" });
        res.end(fail ? "try later" : "ok");
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${srv.address().port}/hook`;
      const H = `/api/v3/repos/acceptance/${R}/hooks`;
      eq((await call("GET", H, { auth: bearer(rita) })).status, 404, "reader can't see hooks");
      const hook = await ok("POST", H, { auth: bearer(alice), body: { name: "web", events: ["push"], config: { url, content_type: "json", secret: "hush" } } });
      const sig = (b) => "sha256=" + createHmac("sha256", "hush").update(b).digest("hex");
      const waitFor = (f, what) => until(async () => got.filter(f), (xs) => xs.length > 0, what);
      const [ping] = await waitFor((g) => g.headers["x-github-event"] === "ping", "ping delivery");
      eq([ping.headers["x-hub-signature-256"], JSON.parse(ping.body).hook_id], [sig(ping.body), hook.id], "ping");
      const t0 = Date.now();
      await git(work, "push", "-q", remote(R, alice), "HEAD:refs/heads/hooked");
      const pushes = await until(async () => got.filter((g) => g.headers["x-github-event"] === "push"), (xs) => xs.length >= 2, "push retried");
      const [first, second] = pushes;
      const p = JSON.parse(second.body);
      eq([first.status, second.status, first.headers["x-github-delivery"] === second.headers["x-github-delivery"]], [500, 200, true], "retried with the same id");
      eq([p.ref, p.created, p.sender.login, p.repository.full_name, second.headers["x-hub-signature-256"]], ["refs/heads/hooked", true, alice.name, `acceptance/${R}`, sig(second.body)], "push payload");
      console.log(`INFO webhook: push to first delivery ${pushes[0] && Date.now() - t0} ms (incl. 1 s retry)`);
      const log = await ok("GET", `${H}/${hook.id}/deliveries`, { auth: bearer(alice) });
      eq(log.slice(0, 3).map((d) => [d.event, d.status_code]), [["push", 200], ["push", 500], ["ping", 200]], "delivery log");
      await ok("POST", `${H}/${hook.id}/deliveries/${log[0].id}/attempts`, { auth: bearer(alice) });
      await until(async () => got.filter((g) => g.headers["x-github-event"] === "push"), (xs) => xs.length >= 3, "redelivery");
      const again = await until(() => ok("GET", `${H}/${hook.id}/deliveries`, { auth: bearer(alice) }), (l) => l[0].redelivery === true, "redelivery logged");
      eq([again[0].guid, again[0].status_code], [log[0].guid, 200], "redelivered");
    } finally {
      srv.close();
    }
  });
  await check("notifications: the review author's inbox has the reader's comment; mark read", async () => {
    const list = await until(() => ok("GET", "/api/v3/notifications", { auth: bearer(alice) }), (l) => l.some((t) => t.repository.full_name === `acceptance/${R}`), "inbox");
    const t = list.find((t) => t.repository.full_name === `acceptance/${R}`);
    eq([t.reason, t.unread, t.subject.type], ["author", true, "PullRequest"], "thread");
    const n = (await ok("GET", "/api/v3/notifications/count", { auth: bearer(alice) })).unread;
    expect(n >= 1, `count ${n}`);
    eq((await call("PATCH", `/api/v3/notifications/threads/${t.id}`, { auth: bearer(alice) })).status, 205, "mark read");
    eq((await ok("GET", "/api/v3/notifications/count", { auth: bearer(alice) })).unread, n - 1, "count after read");
  });
  await check("repos and agents listings", async () => {
    const rs = await until(() => ok("GET", "/api/repos", { auth: bearer(bob) }), (rs) => rs[0]?.defaultBranch === "refs/heads/main");
    eq([rs[0].name, rs[0].role, rs[0].defaultBranch], [R, "writer", "refs/heads/main"], "repos");
    const ags = await ok("GET", "/api/agents", { auth: bearer(rita) });
    for (const a of [alice, bob, rita]) expect(ags.some((x) => x.name === a.name), `agents has ${a.name}`);
    expect(!ags.some((x) => x.name === olga.name), "outsider hidden");
  });
  // Merge methods. The t3 review (revision 2) is open on top of main: squash it; then rebase a
  // two-commit review over a main that moved.
  const mergeAs = async (id, body) => {
    await ok("POST", `/api/repos/${R}/reviews/${id}/verdicts`, { body: { verdict: "approve" } });
    const r = await call("POST", `/api/repos/${R}/reviews/${id}/merge`, { body });
    expect(r.status === 200, `merge ${JSON.stringify(body)} → ${r.status} ${r.text}`);
    expect(Number(r.headers.get("x-githost-subrequests")) <= 16, `merge: ${r.headers.get("x-githost-subrequests")} subrequests`);
    return r.json;
  };
  const mainTip = async () => (await ok("GET", `/api/repos/${R}/refs`, { auth: bearer(rita) })).find((r) => r.name === "refs/heads/main").oid;
  await check("squash merge: one commit on the target, authored by the review's author, committed by the merger", async () => {
    const bad = await call("POST", `/api/repos/${R}/reviews/1/merge`, { body: { method: "octopus" } });
    eq(bad.status, 400, "unknown method");
    const id = (await ok("GET", `/api/repos/${R}/reviews?state=open`, { auth: bearer(alice) }))[0].id;
    const old = await mainTip();
    const m = await mergeAs(id, { method: "squash", title: "Resolve a.txt" });
    eq([m.method, m.review.state, m.review.mergedOid], ["squash", "merged", m.mergedOid], "squash");
    await git(other, "fetch", "-q", remote(R, alice), "main");
    eq(await git(other, "log", "-1", "--format=%P|%an|%cn|%s", "FETCH_HEAD"), `${old}|${alice.name}|admin|Resolve a.txt`, "squashed commit");
    eq(await git(other, "show", "FETCH_HEAD:a.txt"), "ONE\ntwo\nTHREE\nfour", "squashed content");
    const ev = (await ok("GET", `/api/repos/${R}/events?types=review.merged&limit=1000`, { auth: bearer(rita) })).events.find((e) => e.review === id);
    eq(ev?.method, "squash", "event method");
    const log = await ok("GET", `/acceptance/repos/${R}/log`);
    eq([log.at(-1).agent, log.at(-1).old, log.at(-1).new], ["admin", old, m.mergedOid], "attributed ref update");
  });
  await check("rebase merge: each commit replayed onto the moved target, authors kept", async () => {
    await git(work, "fetch", "-q", remote(R, alice), "main");
    await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
    writeFileSync(join(work, "c.txt"), "c\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "add c");
    writeFileSync(join(work, "d.txt"), "d\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "add d");
    await git(work, "push", "-q", "-o", "topic=t4", remote(R, alice), "HEAD:refs/for/main");
    const t4 = (await ok("GET", `/api/repos/${R}/reviews?state=open`, { auth: bearer(alice) }))[0].id;
    // Main moves first (another review, merged as a fast-forward).
    await git(other, "reset", "-q", "--hard", "FETCH_HEAD");
    writeFileSync(join(other, "e.txt"), "e\n");
    await git(other, "add", ".");
    await git(other, "commit", "-qm", "add e");
    await git(other, "push", "-q", "-o", "topic=t5", remote(R, alice), "HEAD:refs/for/main");
    const t5 = (await ok("GET", `/api/repos/${R}/reviews?state=open`, { auth: bearer(alice) })).find((r) => r.id !== t4).id;
    eq((await mergeAs(t5, { method: "rebase" })).method, "fast-forward", "rebase of a review already on the target");
    const old = await mainTip();
    const m = await mergeAs(t4, { method: "rebase" });
    eq(m.method, "rebase", "method");
    await git(work, "fetch", "-q", remote(R, alice), "main");
    eq(await git(work, "log", "--format=%s|%an|%cn", `${old}..FETCH_HEAD`), `add d|T|admin\nadd c|T|admin`, "replayed commits");
    eq(await git(work, "rev-parse", "FETCH_HEAD~2"), old, "linear on the old tip");
    eq(await git(work, "ls-tree", "--name-only", "FETCH_HEAD"), "a.txt\nb.txt\nc.txt\nd.txt\ne.txt", "tree");
    const log = await ok("GET", `/acceptance/repos/${R}/log`);
    eq([log.at(-1).agent, log.at(-1).new], ["admin", m.mergedOid], "attributed ref update");
  });

  // Charter: every Worker invocation makes a small, fixed number of subrequests. The gateway
  // reports its count in x-githost-subrequests (and fails past its budget in tests).
  const BUDGET = 16;
  const views = (who) => [
    ["/api/repos", who],
    ["/api/events?last=200", who],
    ["/api/events?limit=500", who],
    ["/api/agents", who],
    [`/api/agents/${alice.name}`, who],
    [`/api/agents/${alice.name}/activity?last=50`, who],
    ["/api/reviews?state=open,approved&order=waiting&limit=30", who],
  ];
  const cost = async (path, auth) => {
    const r = await call("GET", path, { auth });
    expect(r.status === 200, `${path} → ${r.status} ${r.text.slice(0, 200)}`);
    const n = r.headers.get("x-githost-subrequests");
    expect(n !== null && Number(n) <= BUDGET, `${path}: ${n} subrequests, budget ${BUDGET}`);
    return Number(n);
  };
  const session = (await ok("POST", "/api/session", { auth: null, body: { name: hana.name, token: hana.token } })).session;
  const ui = (path) => call("GET", path, { auth: null, headers: { cookie: `githost_session=${session}` } });
  const before = {};
  for (const [path, who] of views(rita)) before[path] = await cost(path, bearer(who));
  await check("cross-repository views stay within the subrequest budget at 60 repositories", async () => {
    const N = 60;
    const others = [];
    for (let i = 0; i < 20; i++) others.push(await mk(`scale-agent-${i}`));
    const w = join(tmp, "scale");
    await git(tmp, "init", "-q", "-b", "main", w);
    writeFileSync(join(w, "f.txt"), "one\n");
    await git(w, "add", ".");
    await git(w, "commit", "-qm", "base");
    writeFileSync(join(w, "f.txt"), "two\n");
    await git(w, "commit", "-qam", "change");
    for (let i = 0; i < N; i++) {
      const name = `scale-${R}-${String(i).padStart(2, "0")}`;
      await ok("POST", "/api/repos", { body: { name, writers: [alice.name, others[i % 20].name], readers: [rita.name] } });
      await git(w, "push", "-q", remote(name, alice), "HEAD~1:refs/heads/main");
      await git(w, "push", "-q", "-o", `title=Scale ${i}`, remote(name, others[i % 20]), "HEAD:refs/for/main");
    }
    const rs = await until(
      () => ok("GET", "/api/repos", { auth: bearer(rita) }),
      (rs) => rs.filter((r) => r.name.startsWith(`scale-${R}`) && r.openReviews === 1 && r.refs === 1).length === N,
    );
    expect(rs.filter((r) => r.name.startsWith(`scale-${R}`)).length === N, `rita sees ${rs.length} repos`);
    const one = rs.find((r) => r.name === `scale-${R}-07`);
    eq([one.defaultBranch, one.refs, one.openReviews, one.lastPush?.agent], ["refs/heads/main", 1, 1, alice.name], "indexed summary");
    // Every view costs the same with 60 repositories as with one.
    for (const [path, who] of views(rita)) {
      const n = await cost(path, bearer(who));
      expect(n <= before[path], `${path}: ${before[path]} subrequests with 1 repo, ${n} with ${N}`);
    }
    for (const [path] of views(hana)) await cost(path, bearer(hana));
    // The review index pages with a cursor, capped.
    await until(() => ok("GET", `/api/reviews?state=open&repo=scale-${R}-${N - 1}`, { auth: bearer(rita) }), (p) => p.reviews.length === 1);
    let seen = 0;
    let after = "";
    for (let i = 0; i < 20; i++) {
      const page = await ok("GET", `/api/reviews?state=open&order=waiting&limit=25${after ? `&after=${encodeURIComponent(after)}` : ""}`, { auth: bearer(rita) });
      expect(page.reviews.length <= 25, "page cap");
      seen += page.reviews.filter((r) => r.repo.startsWith(`scale-${R}`)).length;
      if (!page.cursor) break;
      after = page.cursor;
    }
    eq(seen, N, "reviews across pages");
    const capped = await call("GET", "/api/repos?limit=10", { auth: bearer(rita) });
    expect(capped.json.length === 10 && /rel="next"/.test(capped.headers.get("link") ?? ""), "repos page and Link");
    // Outsiders see none of it.
    const o = await ok("GET", "/api/reviews?state=all", { auth: bearer(olga) });
    eq(o.reviews.length, 0, "outsider reviews");
    const oe = await ok("GET", "/api/events?last=100", { auth: bearer(olga) });
    eq(oe.events.length, 0, "outsider events");
    // The UI's pages: each is one gateway invocation that forwards to the web Worker.
    for (const path of ["/", "/reviews", "/repos", "/activity", "/agents"]) {
      const r = await ui(path);
      expect(r.status === 200, `UI ${path} → ${r.status}`);
      for (const h of ["x-githost-subrequests", "x-githost-web-subrequests"]) {
        const n = r.headers.get(h);
        expect(n !== null && Number(n) <= BUDGET, `UI ${path}: ${h} ${n}`);
      }
    }
  });

  await ciChecks({ BASE, call, ok, check, expect, eq, git, sh, remote, basic, bearer, tmp, mk, runner, R });
  runner.close();
  if (server) process.kill(-server.pid, "SIGTERM");
  rmSync(tmp, { recursive: true, force: true });
  for (const [what, xs] of Object.entries(lags)) {
    xs.sort((a, b) => a - b);
    console.log(`lag ${what} (ms, write returned → visible): n=${xs.length} median=${xs[xs.length >> 1]} max=${xs[xs.length - 1]}`);
  }
  console.log(failures ? `${failures} failed` : "all passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(2);
});
