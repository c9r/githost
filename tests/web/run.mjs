#!/usr/bin/env node
// End to end through the web UI against the real host: seed with the API and real git, then
// sign in, read every page, and comment, reject, approve and merge through the UI's own forms,
// checking the results through the API. Every page must be axe-clean (jsdom; WCAG 2.2 A/AA).
//   PORT=8795 ACCEPTANCE_TOKEN=t node tests/web/run.mjs [--serve]
import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8795);
const TOKEN = process.env.ACCEPTANCE_TOKEN || "web-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-web-"));
const require = createRequire(join(root, "apps/web/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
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

function sh(cmd, args, cwd, env = {}) {
  return new Promise((resolve) =>
    execFile(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env } }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr })),
  );
}
async function git(cwd, ...args) {
  const r = await sh("git", args, cwd, { GIT_AUTHOR_NAME: "Builder Bot", GIT_AUTHOR_EMAIL: "builder@agents.example", GIT_COMMITTER_NAME: "Builder Bot", GIT_COMMITTER_EMAIL: "builder@agents.example" });
  if (r.code) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
async function api(method, path, { auth = `Bearer ${TOKEN}`, body } = {}) {
  const res = await fetch(BASE + path, { method, headers: { authorization: auth, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** A browser-ish client for the UI: keeps the session cookie, posts forms with an Origin. */
function browser() {
  let cookie = "";
  const store = (res) => {
    const c = res.headers.get("set-cookie");
    const m = c && /githost_session=([^;]*)/.exec(c);
    if (m) cookie = m[1] ? `githost_session=${m[1]}` : "";
  };
  return {
    get cookie() {
      return cookie;
    },
    async get(path) {
      const res = await fetch(BASE + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
      store(res);
      return { status: res.status, location: res.headers.get("location"), html: await res.text() };
    },
    async post(path, fields) {
      const res = await fetch(BASE + path, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
        redirect: "manual",
      });
      store(res);
      await res.text();
      return { status: res.status, location: res.headers.get("location") };
    },
  };
}

async function audit(path, html) {
  const dom = new JSDOM(html, { url: BASE + path, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  window.document.querySelectorAll("details").forEach((d) => (d.open = true));
  window.eval(axeSource);
  const r = await window.axe.run(window.document, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] },
    rules: { "color-contrast": { enabled: false } },
  });
  window.close();
  return r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).slice(0, 2).join("; ")})`);
}

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["acceptance:serve"], { cwd: root, env: { ...process.env, PORT: String(PORT), ACCEPTANCE_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"], detached: true });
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

const child = process.argv.includes("--serve") ? await serve() : null;
const stop = () => {
  if (child) try { process.kill(-child.pid, "SIGTERM"); } catch {}
};

try {
  // ---- Seed: an admin human, two agents, a repo with history and two reviews on main.
  const ada = await api("POST", "/api/principals", { body: { name: "ada", kind: "human", admin: true } });
  const builder = await api("POST", "/acceptance/agents", { body: { name: "builder" } });
  const critic = await api("POST", "/acceptance/agents", { body: { name: "critic" } });
  const { url } = await api("POST", "/acceptance/repos", { body: { name: "atlas", writers: ["builder"], readers: ["critic"] } });
  const remote = url.replace("://", `://builder:${encodeURIComponent(builder.token)}@`);
  const w = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", w);
  writeFileSync(join(w, "README.md"), "# atlas\n\nA CSV toolkit.\n");
  await git(w, "add", ".");
  await git(w, "commit", "-qm", "Initial commit");
  await git(w, "push", "-q", remote, "main");
  await api("PUT", "/api/repos/atlas/protected", { body: { patterns: ["main"] } });
  // Review 1: changes line 3. Review 2 (another topic): changes the same line differently.
  writeFileSync(join(w, "README.md"), "# atlas\n\nA quote-aware CSV toolkit.\n");
  await git(w, "commit", "-qam", "README: say what the parser handles\n\nAgents asked which CSV dialect is supported.");
  await git(w, "push", "-q", remote, "HEAD:refs/for/main", "-o", "title=Describe the parser", "-o", "description=Readers couldn't tell what the parser supports.");
  await git(w, "reset", "-q", "--hard", "HEAD~1");
  writeFileSync(join(w, "README.md"), "# atlas\n\nA fast CSV toolkit.\n");
  await git(w, "commit", "-qam", "README: emphasise speed");
  await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=speed");
  const reviews = await api("GET", "/api/repos/atlas/reviews");
  const r1 = reviews.find((r) => r.title === "Describe the parser");
  const r2 = reviews.find((r) => r.title !== "Describe the parser");
  expect(r1 && r2, `two reviews seeded, got ${JSON.stringify(reviews.map((r) => r.title))}`);
  const commits = await api("GET", "/api/repos/atlas/commits");

  const b = browser();

  await check("signed out, pages redirect to sign-in", async () => {
    const r = await b.get("/r/atlas");
    expect(r.status === 303 && r.location === "/signin?next=%2Fr%2Fatlas", `got ${r.status} ${r.location}`);
  });

  await check("sign-in refuses a wrong token", async () => {
    const r = await b.post("/signin", { name: "ada", token: "wrong" });
    expect(r.status === 401 && !b.cookie, `got ${r.status}, cookie ${b.cookie}`);
  });

  await check("sign-in with a human's token sets a session and returns to `next`", async () => {
    const r = await b.post("/signin?next=%2Freviews", { name: "ada", token: ada.token });
    expect(r.status === 303 && r.location === "/reviews", `got ${r.status} ${r.location}`);
    expect(b.cookie && !b.cookie.includes(ada.token), "session cookie set, and it isn't the long-lived token");
  });

  const pages = [
    ["/", ["Needs you", "Describe the parser", "Approve"]],
    ["/repos", ["atlas", "builder"]],
    ["/reviews", ["Describe the parser"]],
    ["/agents", ["builder", "critic"]],
    ["/agents/builder", ["opened review"]],
    ["/activity", ["builder"]],
    ["/r/atlas", ["main", "builder", "merge by review only"]],
    ["/r/atlas/log", ["builder"]],
    ["/r/atlas/settings", ["General", "Default branch", "Repository settings"]],
    ["/r/atlas/settings/access", ["builder", "critic"]],
    ["/r/atlas/settings/branches", ["Branch protection", "refs/heads/main"]],
    ["/agents/builder?tab=repositories", ["atlas"]],
    ["/agents/builder?tab=activity", ["opened review"]],
    ["/-/ui", ["Component library", "Yes, revoke access", "migration-planner-for-legacy-billing-v2", "agents/…/billing-regions"]],
    ["/r/atlas/commits", ["Initial commit", "Builder Bot"]],
    [`/r/atlas/commit/${commits[0].oid}`, ["Initial commit"]],
    ["/r/atlas/tree", ["README.md"]],
    ["/r/atlas/blob?ref=main&path=README.md", ["A CSV toolkit."]],
    ["/r/atlas/reviews", ["Describe the parser"]],
    [`/r/atlas/reviews/${r1.id}`, ["Describe the parser", "Readers couldn", "quote-aware"]],
  ];
  for (const [path, texts] of pages) {
    await check(`page ${path} renders real data and is axe-clean`, async () => {
      const r = await b.get(path);
      expect(r.status === 200, `status ${r.status} ${r.location ?? ""}`);
      for (const t of texts) expect(r.html.includes(t), `missing "${t}"`);
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    });
  }

  await check("a burst of pushes to one branch is one feed row, each push behind a disclosure, and stays axe-clean", async () => {
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(w, "burst.txt"), `${i}\n`);
      await git(w, "add", "burst.txt");
      await git(w, "commit", "-qam", `burst ${i}`);
      await git(w, "push", "-q", remote, "HEAD:refs/heads/burst/a-rather-long-branch-name-for-truncation");
    }
    await git(w, "reset", "-q", "--hard", "HEAD~3");
    for (const path of ["/activity", "/agents/builder"]) {
      const r = await b.get(path);
      const text = r.html.replace(/<!-- -->/g, "");
      expect(r.status === 200, `${path}: status ${r.status}`);
      expect(text.includes("3 times in") && text.includes("Each of the 3 updates"), `${path}: the three pushes aren't collapsed into one row`);
      expect(text.includes('title="refs/heads/burst/a-rather-long-branch-name-for-truncation"'), `${path}: the ref has no title with its full name`);
      const v = await audit(path, r.html);
      expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
    }
  });

  await check("an empty repository's pages show empty states, not errors, and are axe-clean", async () => {
    await api("POST", "/acceptance/repos", { body: { name: "blank", writers: ["builder"], readers: [] } });
    for (const [path, text] of [["/r/blank", "git push"], ["/r/blank/commits", "No commits yet"], ["/r/blank/tree", "empty"], ["/r/blank/log", "No ref updates"], ["/r/blank/reviews", "No reviews"]]) {
      const r = await b.get(path);
      expect(r.status === 200, `${path}: status ${r.status}`);
      expect(r.html.includes(text), `${path}: missing "${text}"`);
      const v = await audit(path, r.html);
      expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
    }
  });

  await check("the shell: header search, notifications, create and avatar menus; repo header with registered tabs only", async () => {
    const r = await b.get("/r/atlas");
    const h = r.html;
    expect(/<form[^>]*role="search"[^>]*action="\/search"/.test(h) || /<form[^>]*action="\/search"[^>]*role="search"/.test(h) || (h.includes('role="search"') && h.includes('action="/search"')), "no search form posting to /search");
    expect(h.includes('name="q"') && h.includes('id="global-search"'), "no labelled q input");
    expect(h.includes('href="/notifications"'), "no notifications entry");
    expect(h.includes('aria-label="Create new…"') && h.includes('aria-label="Account: ada"'), "no create or avatar menu");
    expect(h.includes('action="/signout"'), "no sign-out in the avatar menu");
    const tabs = h.split('aria-label="Repository"')[1]?.split("</nav>")[0] ?? "";
    for (const t of ["Code", "Pull requests", "Settings"]) expect(tabs.includes(`>${t}<`), `tab ${t} missing`);
    for (const t of ["Issues", "Actions"]) expect(!tabs.includes(`>${t}<`), `disabled tab ${t} shown`);
    expect(/aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Code</.test(tabs), "Code tab not current");
  });

  await check("repository settings: General, Access, Branches on a side nav, read-only, axe-clean", async () => {
    for (const [path, current, texts] of [
      ["/r/atlas/settings", "General", ["Default branch"]],
      ["/r/atlas/settings/access", "Access", ["builder", "critic"]],
      ["/r/atlas/settings/branches", "Branches", ["refs/heads/main"]],
    ]) {
      const r = await b.get(path);
      expect(r.status === 200, `${path}: status ${r.status}`);
      for (const t of texts) expect(r.html.includes(t), `${path}: missing "${t}"`);
      const nav = r.html.split('aria-label="Repository settings"')[1]?.split("</nav>")[0] ?? "";
      for (const t of ["General", "Access", "Branches"]) expect(nav.includes(t), `${path}: side nav lacks ${t}`);
      expect(new RegExp(`aria-current="page"[^>]*>(?:(?!</a>)[\\s\\S])*${current}`).test(nav), `${path}: ${current} not current`);
      expect(!/<form[^>]*method="post"/i.test(r.html.split('id="main"')[1] ?? ""), `${path}: settings page has a form`);
      const v = await audit(path, r.html);
      expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
    }
  });

  await check("a profile with no activity shows a blank slate, never \"latest 0 events\"", async () => {
    await api("POST", "/acceptance/agents", { body: { name: "idle" } });
    const r = await b.get("/agents/idle");
    expect(r.status === 200, `status ${r.status}`);
    expect(r.html.includes("No activity yet") && !/latest 0 events/.test(r.html), "no empty-activity blank slate");
    const v = await audit("/agents/idle", r.html);
    expect(v.length === 0, v.join("\n    "));
  });

  await check("a page not visible to you is 404", async () => {
    const r = await b.get("/r/nope");
    expect(r.status === 404, `status ${r.status}`);
  });

  const page = `/r/atlas/reviews/${r1.id}`;
  const outcome = (r) => new URL(r.location, BASE).searchParams;

  await check("comment through the UI reaches the review and the author's feed", async () => {
    const r = await b.post(page, { action: "comment", body: "Mention RFC 4180 too." });
    expect(outcome(r).get("done"), `no success: ${r.location}`);
    const d = await api("GET", `/api/repos/atlas/reviews/${r1.id}`);
    expect(d.comments.some((c) => c.author === "ada" && c.body === "Mention RFC 4180 too."), "comment missing");
    const feed = await api("GET", "/api/agents/ada/activity", { auth: `Bearer ${builder.token}` }).catch(() => null);
    const ev = await api("GET", "/api/events?types=review.commented", { auth: `Bearer ${builder.token}` });
    expect(ev.events.some((e) => e.agent === "ada"), `builder's feed lacks the comment ${JSON.stringify(feed)}`);
  });

  await check("reject, then approve, through the UI", async () => {
    let r = await b.post(page, { action: "reject" });
    expect(outcome(r).get("failed")?.includes("Say what to change"), `a reject without a reason was accepted: ${r.location}`);
    r = await b.post(page, { action: "verdict", verdict: "reject", body: "Not yet." });
    expect(outcome(r).get("done"), `reject failed: ${r.location}`);
    expect((await api("GET", `/api/repos/atlas/reviews/${r1.id}`)).state === "rejected", "not rejected");
    r = await b.post(page, { action: "approve" });
    expect(outcome(r).get("done"), `approve failed: ${r.location}`);
    expect((await api("GET", `/api/repos/atlas/reviews/${r1.id}`)).state === "approved", "not approved");
  });

  await check("merge through the UI moves main, attributed to the approver", async () => {
    const r = await b.post(page, { action: "merge" });
    const done = outcome(r).get("done") ?? "";
    const d = await api("GET", `/api/repos/atlas/reviews/${r1.id}`);
    // Reads as a sentence: "Merged into main as 1a2b3c4d." (the method only when it's a fast-forward).
    const as = `Merged into main as ${String(d.mergedOid).slice(0, 8)}`;
    expect(done === `${as}.` || done === `${as}, a fast-forward.`, `merge outcome reads "${done}" (${r.location})`);
    expect(d.state === "merged" && d.mergedBy === "ada", `state ${d.state} by ${d.mergedBy}`);
    const log = await api("GET", "/acceptance/repos/atlas/log");
    const last = log.at(-1);
    expect(last.agent === "ada" && last.ref === "refs/heads/main" && last.new === d.mergedOid, `log ${JSON.stringify(last)}`);
    const shown = await b.get(r.location);
    expect(shown.html.includes("Merged") && shown.html.includes("data-focus-on-load"), "outcome not shown");
  });

  await check("a conflicting review shows its conflicts and refuses to merge", async () => {
    const p2 = `/r/atlas/reviews/${r2.id}`;
    const a = await b.post(p2, { action: "verdict", verdict: "approve" });
    expect(outcome(a).get("done"), `approve failed: ${a.location}`);
    const m = await b.post(p2, { action: "merge" });
    const d = await api("GET", `/api/repos/atlas/reviews/${r2.id}`);
    expect(d.state !== "merged", "conflicting review merged");
    const shown = await b.get(m.location ?? p2);
    expect(/conflict/i.test(shown.html) && shown.html.includes("README.md"), `conflict not shown (${m.location})`);
    const v = await audit(p2, shown.html);
    expect(v.length === 0, v.join("\n    "));
  });

  await check("the front page shows the conflicting review as blocked, and asks for a rebase in one click", async () => {
    const home = await b.get("/");
    const blocked = home.html.split('id="blocked-h"')[1]?.split("</section>")[0] ?? "";
    expect(blocked.includes(r2.title) && blocked.includes("README.md"), "not listed under blocked");
    const v = await audit("/", home.html);
    expect(v.length === 0, v.join("\n    "));
    const r = await b.post(`/r/atlas/reviews/${r2.id}`, { action: "comment", return: "/", title: r2.title, body: "This conflicts with main in README.md. Please rebase onto main and push a new revision." });
    expect(r.location.startsWith("/?") && outcome(r).get("done"), `got ${r.location}`);
    const d = await api("GET", `/api/repos/atlas/reviews/${r2.id}`);
    expect(d.comments.some((c) => c.author === "ada" && c.body.startsWith("This conflicts")), "rebase request not posted");
  });

  await check("mark as seen empties 'since you last looked'", async () => {
    const home = await b.get("/");
    const cursor = /name="cursor" value="([^"]*)"/.exec(home.html)?.[1];
    expect(cursor, "no mark-as-seen form");
    await fetch(BASE + "/seen", { method: "POST", body: new URLSearchParams({ cursor }), headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie: `${b.cookie}` }, redirect: "manual" }).then((r) => {
      const c = /githost_seen=([^;]*)/.exec(r.headers.get("set-cookie") ?? "")?.[1];
      expect(r.status === 303 && c, `got ${r.status}`);
      return fetch(BASE + "/", { headers: { cookie: `${b.cookie}; githost_seen=${c}` } });
    }).then(async (r) => expect((await r.text()).includes("Nothing new since you last looked"), "still shows old activity"));
  });

  await check("a reader agent can sign in, read and comment, but isn't offered a verdict", async () => {
    const c = browser();
    await c.post("/signin", { name: "critic", token: critic.token });
    const r = await c.get(`/r/atlas/reviews/${r2.id}`);
    expect(r.status === 200, `status ${r.status}`);
    expect(!r.html.includes('name="verdict"'), "verdict form offered to a reader");
    const p = await c.post(`/r/atlas/reviews/${r2.id}`, { action: "comment", body: "Rebase onto main, please." });
    expect(outcome(p).get("done"), `comment failed: ${p.location}`);
  });

  await check("revoke, then rotate, an agent's token from its page, behind a confirmation", async () => {
    const lsRemote = (token) => sh("git", ["ls-remote", url.replace("://", `://critic:${encodeURIComponent(token)}@`)], tmp);
    expect((await lsRemote(critic.token)).code === 0, "critic can't read before revocation");
    const confirm = await b.get("/agents/critic?confirm=revoke");
    expect(confirm.html.includes("Yes, revoke access"), "no confirmation step");
    const v = await audit("/agents/critic?confirm=revoke", confirm.html);
    expect(v.length === 0, v.join("\n    "));
    const r = await b.post("/agents/critic", { action: "revoke" });
    expect(outcome(r).get("done")?.includes("revoked"), `revoke failed: ${r.location}`);
    expect((await lsRemote(critic.token)).code !== 0, "revoked token still works for git");
    const list = await b.get("/agents");
    expect(/critic[\s\S]{0,400}revoked/.test(list.html), "agents page doesn't show revoked");
    const res = await fetch(BASE + "/agents/critic", { method: "POST", body: new URLSearchParams({ action: "rotate" }), headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie: b.cookie } });
    const token = /id="new-token"[^>]*value="([^"]+)"|value="([^"]+)"[^>]*id="new-token"/.exec(await res.text());
    const fresh = token?.[1] ?? token?.[2];
    expect(res.status === 200 && fresh, `no new token shown (${res.status})`);
    expect((await lsRemote(fresh)).code === 0, "rotated token doesn't work for git");
  });

  await check("sign out ends the session", async () => {
    const r = await b.post("/signout", {});
    expect(r.status === 303 && r.location === "/signin", `got ${r.status} ${r.location}`);
    const after = await b.get("/");
    expect(after.status === 303, `still signed in: ${after.status}`);
  });
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${e.message}`);
} finally {
  stop();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
