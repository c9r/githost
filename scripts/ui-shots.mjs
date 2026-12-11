#!/usr/bin/env node
// `node scripts/ui-shots.mjs --shoot [--states | --rows [ids] [--scales 1,2]] [--executable PATH] [--out DIR] [--only id,id] [--base URL --seed FILE]`
// `node scripts/ui-shots.mjs --check [...]`
//
// Screenshot every page and state of the web UI, in light and dark, at 1440 and 390 wide,
// full page, into <program>/ui-review/<githost-sha>/ with a README index, then refresh the
// README's images in docs/screenshots/ (WebP) and their captions.
//
// It serves githost (scripts/serve.mjs on a free port), seeds it (scripts/seed-demo.mjs),
// signs the seeded human admin in through POST /api/session, and drives Chrome through
// playwright-core: the platform browser at $PROGRAM_BROWSER (CDP) when set, else the installed Google Chrome, or any Chromium with --executable.
// With --base and --seed it uses a host that is already running and seeded.
// --check does everything except shooting: it fetches every URL with the session cookie and
// checks its status. With neither flag it prints the shot list.
// A whole shoot (no --only) also crops every interaction state (STATE_TARGETS: rest, hover, focus,
// active, at 2x) into states/; --states shoots those alone.
// --rows crops dense text rows (ROW_TARGETS: Lately, a review timeline, a table) into rows/, one
// page load per page, the first rows of each cut out of screencast frames at 2x (--scales 1,2 for
// 1x as well), light and dark, 1440 and 390. Alone, it shoots nothing else: for checking text on
// its baseline, a mark beside a name, a row's rhythm, up close.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startFakeRunner } from "../tests/api/fake-runner.mjs";
import { capture, captures, fullShot as fullPng } from "../tests/ui/shoot.mjs";
import { seedCi } from "./seed-ci.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const flag = (k) => args.includes(k);
const CHECK = flag("--check");
const SHOOT = flag("--shoot");
const EXECUTABLE = opt("--executable");
const ONLY = opt("--only")?.split(",");
// --states: the interaction-state crops (STATE_TARGETS); alone, or with --only, those pages too.
const STATES_ONLY = flag("--states");
const ROWS_ONLY = flag("--rows");
// `--rows counts,labels`: those ROW_TARGETS alone.
const ROW_IDS = opt("--rows") && !opt("--rows").startsWith("--") ? opt("--rows").split(",") : null;
const SCALES = (opt("--scales") ?? "2").split(",").map(Number);
// Dense text rows (rowShots below): a page (by shot id, so seeded paths resolve) and the rows on it.
const ROW_TARGETS = [
  { id: "lately", title: "Overview, Lately", shot: "needs-you", rows: 'section[aria-labelledby="since-h"] li.event' },
  { id: "timeline", title: "A review's timeline", shot: "pull-branch", rows: "li.ev" },
  { id: "table", title: "A table (commits)", shot: "commits", rows: "table.data tbody tr" },
  { id: "counts", title: "Overview, section headings with a count", shot: "needs-you", rows: "h2:has(.count)" },
  { id: "counters", title: "Counters (/-/ui)", shot: "ui", rows: "#counters .row" },
  { id: "labels", title: "Labels in a timeline", shot: "pull-branch", rows: "li.ev:has(.label)" },
  { id: "pull-rows", title: "Pull request list rows", shot: "pulls", rows: "li.pull-row" },
  { id: "files", title: "A commit's changed files", shot: "commit", rows: "ul.filelist" },
];
const ROWS_PER_TARGET = 6;
const THEMES = ["light", "dark"];
const WIDTHS = [1440, 390];
// Interaction-state targets (see stateShots below).
const STATE_TARGETS = [
  { id: "underline-nav-current", title: "UnderlineNav, the current tab (the reference for selected)", path: "/acceptance/atlas", frame: "nav.underline-nav", el: 'nav.underline-nav a[aria-current="page"]' },
  { id: "underline-nav-other", title: "UnderlineNav, another tab", path: "/acceptance/atlas", frame: "nav.underline-nav", el: 'nav.underline-nav a:not([aria-current])' },
  { id: "header-section-current", title: "Header section, current (Repositories)", path: "/acceptance/atlas", frame: "nav.sections", el: 'nav.sections a[aria-current="page"]', ref: "underline-nav-current" },
  { id: "header-section-other", title: "Header section, another", path: "/acceptance/atlas", frame: "nav.sections", el: 'nav.sections a:not([aria-current])' },
  { id: "bell-current", title: "Notifications bell, on /notifications", path: "/notifications", frame: ".icon-btn.notif", pad: 16, el: ".icon-btn.notif", ref: "underline-nav-current" },
  { id: "bell", title: "Notifications bell, elsewhere", path: "/acceptance/atlas", frame: ".icon-btn.notif", pad: 16, el: ".icon-btn.notif" },
  { id: "subnav-current", title: "SubNav, the current item", path: "/acceptance/atlas/issues", frame: "nav.subnav", el: 'nav.subnav a[aria-current="page"]', ref: "underline-nav-current" },
  { id: "subnav-other", title: "SubNav, another item", path: "/acceptance/atlas/issues", frame: "nav.subnav", el: 'nav.subnav a:not([aria-current])' },
  { id: "settings-nav-current", title: "Settings side nav, the current item", path: "/settings/tokens", frame: ".settings-nav", el: '.settings-nav a[aria-current="page"]', ref: "underline-nav-current" },
  { id: "settings-nav-other", title: "Settings side nav, another item", path: "/settings/tokens", frame: ".settings-nav", el: '.settings-nav a:not([aria-current])' },
  { id: "settings-nav-390-current", title: "Settings nav at 390 (tabs), the current item", width: 390, path: "/settings/agents", frame: ".settings-nav ul", el: '.settings-nav a[aria-current="page"]', ref: "underline-nav-current" },
  { id: "drawer-current", title: "Header drawer at 390, the current section", width: 390, path: "/acceptance/atlas", open: "details.drawer > summary", frame: ".drawer .nav-list", el: '.drawer .nav-list a[aria-current="page"]', ref: "underline-nav-current" },
  { id: "button-primary", title: "Primary button", path: "/settings/tokens", frame: ".page-header-actions .btn-primary", pad: 16, el: ".page-header-actions .btn-primary" },
  { id: "button", title: "Secondary button (an issues filter menu toggle)", path: "/acceptance/atlas/issues", frame: "details.menu > summary.btn:not(.btn-primary)", pad: 16, el: "details.menu > summary.btn:not(.btn-primary)" },
  { id: "menu-item", title: "Menu item, in the open account menu", path: "/acceptance/atlas", open: ".avatar-menu > summary", frame: ".avatar-menu .menu-panel", pad: 12, el: ".avatar-menu .menu-list a" },
  { id: "table-row", title: "Table row (commits)", path: "/acceptance/atlas/commits", frame: "table.data tbody tr", pad: 4, el: "table.data tbody tr a[href*='/commit/']", rowHover: true },
  { id: "table-row-1024", title: "Table row (commits) at 1024: the pusher column keeps its names", width: 1024, path: "/acceptance/atlas/commits", frame: "table.data tbody tr", pad: 4, el: "table.data tbody tr a[href*='/commit/']", rowHover: true },
  { id: "table-row-390", title: "Table row (commits) at 390, as a card", width: 390, path: "/acceptance/atlas/commits", frame: "table.data tbody tr", pad: 4, el: "table.data tbody tr a[href*='/commit/']", rowHover: true },
];
const STATES = ["rest", "hover", "focus", "active"];

/** The merge banner, worded as the review page words it after a merge. */
const banner = (s) => `Merged into main as ${s.merged.oid.slice(0, 8)}${s.merged.method === "fast-forward" ? ", a fast-forward" : ""}.`;

/** Every page and state. `path` may use the seed's values via functions; `auth: false` shoots signed out. */
function shots(s) {
  const R = (topic) => `/acceptance/atlas/pull/${s.reviews[topic]}`;
  const I = (k) => `/acceptance/atlas/issues/${s.issues?.[k]}`;
  const PR = (k) => `/acceptance/atlas/pull/${s.pulls?.[k]}`;
  return [
    { id: "signin", title: "Sign in", path: "/signin", auth: false },
    { id: "signin-next", title: "Sign in, redirected from a deep link", path: "/signin?next=%2Facceptance%2Fatlas", auth: false },
    { id: "needs-you", title: "Needs you (front page)", path: "/" },
    { id: "needs-you-flash", title: "Needs you, after an action failed", path: "/?failed=%E2%80%9CCache%20lookups%20for%20an%20hour%E2%80%9D%3A%20The%20target%20branch%20moved%20while%20merging.%20Try%20again." },
    { id: "repos", title: "Repositories", path: "/repos" },
    { id: "repo", title: "Repository front page: files and README (atlas)", path: "/acceptance/atlas" },
    { id: "branches", title: "Branches", path: "/acceptance/atlas/branches" },
    { id: "tags", title: "Tags", path: "/acceptance/atlas/tags" },
    { id: "releases", title: "Releases", path: "/acceptance/atlas/releases" },
    { id: "release", title: "A release: notes, assets, the tag's commit", path: "/acceptance/atlas/releases/tag/v1.0.0" },
    { id: "repo-scoped", title: "Repository overview, scoped writer, many pushes (ledger)", path: "/acceptance/ledger" },
    { id: "repo-empty", title: "Repository overview, empty, long name", path: "/acceptance/quarterly-close-reconciliation-and-audit-trail" },
    { id: "ui", title: "Component library (/-/ui)", path: "/-/ui" },
    { id: "settings-profile", title: "Your settings: Profile (editable)", path: "/settings/profile" },
    { id: "settings-agents", title: "Your settings: Agents (one active, one revoked)", path: "/settings/agents" },
    { id: "org-agents", title: "An org's agents, as its owner (one active, one revoked)", path: "/orgs/routing/agents" },
    { id: "org-agents-new", title: "An org's agents: the new-agent form", path: "/orgs/routing/agents?new=1" },
    { id: "repo-settings", title: "Repository settings: General", path: "/acceptance/atlas/settings" },
    { id: "repo-settings-access", title: "Repository settings: Access", path: "/acceptance/atlas/settings/access" },
    { id: "repo-settings-branches", title: "Repository settings: Branches", path: "/acceptance/atlas/settings/branches" },
    { id: "log", title: "Ref log", path: "/acceptance/atlas/log" },
    { id: "log-many", title: "Ref log, many updates", path: "/acceptance/ledger/log" },
    { id: "commits", title: "Commits on main", path: "/acceptance/atlas/commits" },
    { id: "commits-many", title: "Commits, 60+ on an agent branch", path: `/acceptance/ledger/commits?ref=${encodeURIComponent("refs/heads/agents/builder-7/init")}` },
    { id: "commit", title: "A commit with a body, a binary file and a long path", path: `/acceptance/atlas/commit/${s.commits.migration}` },
    { id: "commit-merge", title: "The commit a merged review landed", path: `/acceptance/atlas/commit/${s.commits.merged}` },
    { id: "tree", title: "Files at the root", path: "/acceptance/atlas/tree?ref=main" },
    { id: "tree-deep", title: "Files, deep directory", path: `/acceptance/atlas/tree?ref=${encodeURIComponent("agents/migration/billing-regions")}&path=src%2Fintegrations%2Flegacy-billing%2Fregion-lookup` },
    { id: "blob", title: "A file", path: "/acceptance/atlas/blob?ref=main&path=src%2Findex.ts" },
    { id: "blob-binary", title: "A binary file", path: `/acceptance/atlas/blob?ref=${encodeURIComponent("agents/migration/billing-regions")}&path=assets%2Fmarker.png` },
    { id: "search-repos", title: "Search: repositories", path: "/search?q=atlas&type=repositories" },
    { id: "search-commits", title: "Search: commits", path: "/search?q=README&type=commits" },
    { id: "search-issues", title: "Search: issues and pull requests", path: "/search?q=is%3Aopen&type=issues" },
    { id: "search-code", title: "Search: code", path: "/search?q=export&type=code" },
    { id: "blame", title: "Blame of a file", path: "/acceptance/atlas/blame?ref=main&path=src%2Findex.ts" },
    { id: "history-path", title: "History of one file", path: "/acceptance/atlas/commits?ref=main&path=src%2Findex.ts" },
    { id: "compare", title: "Compare a branch with main", path: `/acceptance/atlas/compare?base=main&head=${encodeURIComponent("agents/migration/billing-regions")}` },
    { id: "compare-empty", title: "Compare, nothing chosen yet", path: "/acceptance/atlas/compare" },
    { id: "reviews", title: "Pull requests across repositories, open", path: "/pulls" },
    { id: "reviews-all", title: "Pull requests across repositories, all states", path: "/pulls?state=all" },
    { id: "reviews-empty", title: "Pull requests, empty filter", path: "/acceptance/ledger/pulls?state=closed" },
    { id: "repo-reviews", title: "A repository's pull requests (all states)", path: "/acceptance/atlas/pulls?state=all" },
    { id: "pulls", title: "Pull requests, open", path: "/acceptance/atlas/pulls" },
    { id: "issues", title: "Issues, open", path: "/acceptance/atlas/issues" },
    { id: "issues-closed", title: "Issues, closed (completed and not planned)", path: "/acceptance/atlas/issues?state=closed" },
    { id: "issues-filtered", title: "Issues filtered by label and milestone, menus", path: "/acceptance/atlas/issues?label=geocoding&milestone=1" },
    { id: "issues-empty", title: "Issues, no match", path: "/acceptance/atlas/issues?label=docs&assignee=none&state=closed" },
    { id: "issue-new", title: "New issue (triage fields)", path: "/acceptance/atlas/issues/new" },
    { id: "issue", title: "Issue with labels, assignee, milestone, comments, reactions, events", path: I("diacritics") },
    { id: "issue-fixed", title: "Issue closed by a merged pull request that mentioned it (Fixes #n)", path: I("fixed") },
    { id: "issue-edit", title: "Issue, editing the title and description", path: `${I("diacritics")}?edit=1` },
    { id: "issue-closed", title: "Issue closed as not planned", path: I("w3w") },
    { id: "issue-done", title: "Issue, after a comment was posted", path: `${I("ttl")}?done=Comment%20posted.` },
    { id: "pull-branch", title: "Pull request from a branch: review thread with a suggestion, a loose line comment", path: PR("diacritics") },
    { id: "pull-blocked", title: "Pull request into a protected branch: a required check failing and an approval missing", path: PR("gated") },
    { id: "pull-commits", title: "Pull request commits", path: `${PR("diacritics")}/commits` },
    { id: "pull-files", title: "Pull request files changed, threads under lines", path: `${PR("diacritics")}/files` },
    { id: "pull-files-comment", title: "Files changed, line comment form open", path: `${PR("diacritics")}/files?line=0:RIGHT:6#f0-RIGHT6` },
    { id: "pull-merged-commits", title: "Merged pull request commits", path: `${R("readme")}/commits` },
    { id: "review-open", title: "Review open, with line and general comments", path: R("reverse") },
    { id: "review-approved", title: "Review approved by me, ready to merge, long title", path: R("billing-regions") },
    { id: "review-rejected", title: "Review rejected", path: R("ttl") },
    { id: "review-conflict", title: "Review with conflicts", path: R("intro") },
    { id: "review-merged", title: "Review merged", path: R("readme") },
    { id: "review-done", title: "Review, after an action succeeded", path: `${R("reverse")}?done=Comment%20posted.%20The%20author%20sees%20it%20in%20their%20event%20feed.` },
    // The merge banner exists only after a POST; these show it as the redirect does, with the seed's real merge.
    { id: "review-merged-done", title: "Review, just merged (the merge banner)", path: `${R("readme")}?done=${encodeURIComponent(banner(s))}` },
    { id: "needs-you-merged", title: "Needs you, just merged a review from it", path: `/?done=${encodeURIComponent(banner(s).replace(/^Merged /, "Merged \u201cTighten README\u201d "))}` },
    { id: "search", title: "Code search, no query yet", path: "/search" },
    { id: "search-results", title: "Code search with a query", path: "/search?q=forward&type=code" },
    { id: "search-scoped", title: "Code search, qualified (repo, path)", path: `/search?q=${encodeURIComponent("repo:atlas path:src/ geocode")}&type=code` },
    { id: "search-bad", title: "Code search, a query it can't run", path: `/search?q=${encodeURIComponent("/[unclosed/")}&type=code` },
    { id: "agents", title: "Agents and people", path: "/agents" },
    { id: "agent-busy", title: "An agent with a lot of activity", path: "/agents/builder-7" },
    { id: "agent-repos", title: "An agent's repositories tab", path: "/agents/builder-7?tab=repositories" },
    { id: "agent-activity", title: "An agent's activity tab", path: "/agents/builder-7?tab=activity" },
    { id: "agent-long", title: "An agent with a long name", path: "/agents/migration-planner-for-legacy-billing-v2" },
    { id: "agent-revoked", title: "A revoked agent", path: "/agents/intern-bot" },
    { id: "agent-quiet", title: "An agent with no activity", path: "/agents/auditor" },
    { id: "agent-confirm-revoke", title: "Revoke confirmation", path: "/agents/docs-writer?confirm=revoke#credentials" },
    { id: "me", title: "My own page (human admin)", path: `/agents/${s.human}` },
    { id: "activity", title: "Activity (live feed)", path: "/activity" },
    // Keyboard focus (focus-visible rings): Tab once for keyboard modality, then focus the selector;
    // a viewport shot around it rather than the full page.
    { id: "focus-search", title: "Focus ring: header search", path: "/acceptance/atlas", focus: "#global-search" },
    { id: "focus-bell", title: "Focus ring: notifications bell", path: "/acceptance/atlas", focus: ".icon-btn.notif" },
    { id: "focus-tab", title: "Focus ring: a repository tab", path: "/acceptance/atlas", focus: 'nav[aria-label="Repository"] a[href$="/issues"]' },
    { id: "focus-table", title: "Focus ring: a link in a table", path: "/acceptance/atlas/commits", focus: "table a[href*='/commit/']" },
    { id: "focus-button", title: "Focus ring: a primary button", path: "/settings/tokens", focus: ".page-header-actions .btn-primary" },
    { id: "notifications", title: "Notifications: unread, grouped by repository", path: "/notifications" },
    { id: "notifications-all", title: "Notifications: all, read and unread", path: "/notifications?view=all" },
    { id: "notifications-done", title: "Notifications, after marking one done", path: `/notifications?view=all&done=${encodeURIComponent("Done with “Describe the parser”. It comes back if something new happens.")}` },
    { id: "notifications-empty", title: "Notifications: inbox zero in one repository", path: "/notifications?view=participating&repo=acceptance%2Fledger" },
    ...(s.ci ? [
      { id: "actions", title: "Actions: workflow runs in every state", path: "/acceptance/atlas/actions" },
      { id: "actions-filtered", title: "Actions: failed runs of CI on one branch", path: `/acceptance/atlas/actions?workflow=ci.yml&status=failure&branch=${encodeURIComponent("agents/builder-7/reverse")}` },
      { id: "actions-empty", title: "Actions: no runs match", path: "/acceptance/atlas/actions?actor=nobody" },
      { id: "run-ok", title: "Workflow run, success, jobs in stages", path: `/acceptance/atlas/actions/runs/${s.ci.runs.ok}` },
      { id: "run-failed", title: "Workflow run, failed, second attempt (re-run failed jobs)", path: `/acceptance/atlas/actions/runs/${s.ci.runs.failed}` },
      { id: "run-attempt", title: "Workflow run, its first attempt", path: `/acceptance/atlas/actions/runs/${s.ci.runs.failed}?attempt=1` },
      { id: "run-live", title: "Workflow run in progress (cancel)", path: `/acceptance/atlas/actions/runs/${s.ci.runs.live}` },
      { id: "run-done", title: "Workflow run, after a re-run was asked for", path: `/acceptance/atlas/actions/runs/${s.ci.runs.ok}?done=${encodeURIComponent("Re-running every job. A new attempt has started.")}` },
      { id: "job-failed", title: "Job log, a failed step open", path: `/acceptance/atlas/actions/jobs/${s.ci.jobs.failed}` },
      { id: "job-ok", title: "Job log, success", path: `/acceptance/atlas/actions/jobs/${s.ci.jobs.ok}` },
      { id: "job-live", title: "Job log, live (tailing)", path: `/acceptance/atlas/actions/jobs/${s.ci.jobs.live}` },
      { id: "job-cancelled", title: "Job log, cancelled, with a warning", path: `/acceptance/atlas/actions/jobs/${s.ci.jobs.cancelled}` },
      { id: "commit-checks", title: "A commit with checks (jobs, an agent's check run, a status)", path: `/acceptance/atlas/commit/${s.ci.main}` },
    ] : []),
    { id: "not-found", title: "Not found", path: "/acceptance/no-such-repo", status: 404 },
  ].filter((x) => {
    // A seed step that couldn't run (seed-ci warns) leaves its ids out: skip its shots, shoot the rest.
    if (!/\/undefined(\b|$)/.test(x.path)) return true;
    console.warn(`ui-shots: warning: skipping ${x.id}: the seed has no ids for it`);
    return false;
  });
}

if (!CHECK && !SHOOT) {
  console.log("Pass --shoot to shoot or --check to check. The shot list (review ids come from the seed):\n");
  for (const s of shots({ human: "<human>", reviews: new Proxy({}, { get: (_, k) => `<${String(k)}>` }), commits: new Proxy({}, { get: (_, k) => `<${String(k)}>` }) }))
    console.log(`${s.id.padEnd(22)} ${s.path}${s.auth === false ? "   (signed out)" : ""}`);
  console.log(`\n${THEMES.length} themes x ${WIDTHS.length} widths, full page.`);
  process.exit(0);
}

const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["status", "--porcelain", "--", "apps/web"], { cwd: root, encoding: "utf8" }).trim() !== "";
const out = resolve(opt("--out") ?? join(process.env.PROGRAM_DIR ?? join(root, "..", "program"), "ui-review", sha.slice(0, 12) + (dirty ? "-dirty" : "")));
const TOKEN = process.env.ACCEPTANCE_TOKEN || `shots-${process.pid}`;
let BASE = opt("--base");
let seedFile = opt("--seed");
let server, browser, runner;
// The seed's temp dir: its path is printed when made, and it is removed on every exit path
// (success, failure, SIGINT, SIGTERM, SIGHUP), so a crashed run leaves nothing behind.
let work = null;
const removeWork = () => {
  if (!work) return;
  const w = work;
  work = null;
  try {
    rmSync(w, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`could not remove ${w}: ${e.message}`);
  }
};
process.on("exit", () => {
  server?.kill("SIGTERM");
  removeWork();
});
// On a signal the browser is closed first (at most 5 s), so no Chrome outlives the run.
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])
  process.once(sig, () => Promise.race([browser?.close(), new Promise((r) => setTimeout(r, 5000))]).catch(() => {}).finally(() => process.exit(code)));

try {
  if (!BASE) {
    const port = process.env.PORT ? Number(process.env.PORT) : await freePort();
    BASE = `http://127.0.0.1:${port}`;
    // CI's runner side is played by the seed (scripts/seed-ci.mjs) through a stand-in runner.
    runner = await startFakeRunner();
    server = spawn(process.execPath, [join(root, "scripts/serve.mjs")], { cwd: root, env: { ...process.env, PORT: String(port), ACCEPTANCE_TOKEN: TOKEN, GITHOST_DEV_CLOCK: "1", RUNNER_URL: runner.url }, stdio: ["ignore", "pipe", "pipe"] });
    server.stderr.pipe(process.stderr);
    await new Promise((ok, bad) => {
      createInterface({ input: server.stdout }).on("line", (l) => l.includes("ready") && ok());
      server.on("exit", (c) => bad(new Error(`serve exited (${c})`)));
    });
    // Just after "ready" the first requests can be cancelled while the web worker connects: warm up first.
    for (let i = 0; i < 30; i++) {
      if (await fetch(`${BASE}/signin`).then((r) => r.ok, () => false)) break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    await new Promise((ok) => setTimeout(ok, 2000));
    console.error(`serving ${BASE}`);
  }
  if (!seedFile) {
    work = mkdtempSync(join(tmpdir(), "githost-shots-"));
    console.error(`temp dir ${work}`);
    const r = spawnSync(process.execPath, [join(root, "scripts/seed-demo.mjs"), work], { env: { ...process.env, BASE, ACCEPTANCE_TOKEN: TOKEN }, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`seed failed:\n${r.stdout.split("\n").slice(-6).join("\n")}\n${r.stderr.replace(/^.*xcrun_db.*\n/gm, "")}`);
    seedFile = join(work, "seed.json");
    if (runner) {
      const demo = JSON.parse(readFileSync(seedFile, "utf8"));
      demo.ci = await seedCi({ base: BASE, admin: TOKEN, human: { name: demo.human, token: demo.token }, runner });
      writeFileSync(seedFile, JSON.stringify(demo, null, 2));
    }
    console.error("seeded");
  }
  const seed = JSON.parse(readFileSync(seedFile, "utf8"));
  const session = await post("/api/session", { name: seed.human, token: seed.token });
  const cookie = `githost_session=${session.session}`;
  seed.commits = await findCommits(seed, cookie);
  if (!ONLY || ONLY.some((id) => id.startsWith("search"))) await waitForIndex(cookie);

  const list = (STATES_ONLY || ROWS_ONLY) && !ONLY ? [] : shots(seed).filter((s) => !ONLY || ONLY.includes(s.id));
  let bad = 0;
  for (const s of list) {
    const res = await fetch(BASE + s.path, { headers: s.auth === false ? {} : { cookie }, redirect: "manual" });
    const want = s.status ?? 200;
    if (res.status !== want) { bad++; console.error(`FAIL ${s.id}: ${s.path} -> ${res.status}, expected ${want}`); }
    else if (CHECK) console.error(`ok   ${s.id}`);
  }
  if (CHECK) { console.error(bad ? `${bad} of ${list.length} failed` : `all ${list.length} pages answer as expected`); process.exitCode = bad ? 1 : 0; }
  else {
    mkdirSync(out, { recursive: true });
    const { chromium } = await import("playwright-core");
    browser = process.env.PROGRAM_BROWSER && !EXECUTABLE
      ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER) // the platform's headless Chrome, outside the sandbox
      : await chromium.launch(EXECUTABLE ? { executablePath: EXECUTABLE } : { channel: "chrome" });
    // Every image is a screencast frame (tests/ui/shoot.mjs capture()), never a screenshot: a
    // screenshot holds a display-sleep assertion that keeps the owner's display awake. Pages taller
    // than the viewport are strips, one frame per window-height, stitched.
    const fullShot = async (page, path) => {
      await page.addStyleTag({ content: "html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; }" });
      writeFileSync(path, await fullPng(page));
    };
    for (const theme of THEMES) for (const width of WIDTHS) {
      const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, colorScheme: theme, reducedMotion: "reduce" });
      for (const s of list) {
        await ctx.clearCookies();
        if (s.auth !== false) await ctx.addCookies([{ name: "githost_session", value: session.session, url: BASE }]);
        const page = await ctx.newPage();
        const res = await page.goto(BASE + s.path, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        // Let layout and paint settle: two animation frames.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        if (res?.status() !== (s.status ?? 200)) { bad++; console.error(`FAIL ${s.id} ${theme} ${width}: ${res?.status()}`); }
        // No page scrolls sideways at any width (390 especially): wide content scrolls in its own frame.
        const sw = await page.evaluate(() => document.documentElement.scrollWidth);
        if (sw > width) { bad++; console.error(`FAIL ${s.id} ${theme} ${width}: the page is ${sw}px wide, wider than the viewport`); }
        if (s.focus) {
          await page.keyboard.press("Tab");
          const el = page.locator(s.focus).first();
          // At 390 the header's search sits in the drawer: a hidden target is skipped, not failed.
          if (!(await el.isVisible())) { console.error(`skip ${s.id} ${theme} ${width}: ${s.focus} isn't visible`); await page.close(); continue; }
          await el.focus();
          await el.scrollIntoViewIfNeeded();
        }
        const shot = join(out, `${s.id}.${theme}.${width}.png`);
        if (s.focus) writeFileSync(shot, await capture(page));
        else await fullShot(page, shot);
        await page.close();
      }
      await ctx.close();
      console.error(`shot ${theme} ${width}`);
    }
    if (list.length) {
      writeReadme(out, list, sha, dirty);
      console.error(`${list.length * THEMES.length * WIDTHS.length} shots in ${out}${bad ? `, ${bad} failed` : ""}`);
    }
    if (ROWS_ONLY) bad += await rowShots(out, session.session, sha, shots(seed));
    else {
      if (!ONLY && !STATES_ONLY) await readmeImages(out, sha);
      if (!ONLY || STATES_ONLY) bad += await stateShots(out, session.session, sha);
    }
    process.exitCode = bad ? 1 : 0;
  }
} finally {
  if (browser) console.error(`ui-shots: ${captures.n} captures, ${captures.screenshots} of them screenshots`);
  await browser?.close();
  server?.kill("SIGTERM");
  runner?.close();
  removeWork();
}

/**
 * Interaction states, cropped at 2x: each target in rest, hover, keyboard focus and active (mouse
 * held down), light and dark, at 1440 (or the target's `width`). `frame` is the crop (the target with its siblings, so a
 * selected item is seen beside unselected ones); `el` is the one put in each state. `ref` names
 * the system's reference for the role, to compare against (underline-nav's current tab for every
 * "selected" mark). Writes states/<id>.<state>.<theme>.png and a sheet per target,
 * states/<id>.png (states across, light above dark), and states/README.md.
 */

async function stateShots(dir, sessionId, sha) {
  const sdir = join(dir, "states");
  mkdirSync(sdir, { recursive: true });
  let bad = 0;
  const done = [];
  for (const theme of THEMES) for (const width of [...new Set(STATE_TARGETS.map((t) => t.width ?? 1440))]) {
    const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: "reduce" });
    await ctx.addCookies([{ name: "githost_session", value: sessionId, url: BASE }]);
    for (const t of STATE_TARGETS.filter((t) => (t.width ?? 1440) === width)) for (const state of STATES) {
      const page = await ctx.newPage();
      try {
        await page.goto(BASE + t.path, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        await page.mouse.move(width - 1, width < 600 ? 843 : 899);
        if (t.open) await page.locator(t.open).first().click();
        const el = page.locator(t.el).first();
        // A row's state is the row's: hover the row itself, focus and press its link.
        const target = t.rowHover && state === "hover" ? page.locator(t.frame).first() : el;
        if (!(await el.isVisible())) throw new Error(`${t.el} isn't visible`);
        await el.scrollIntoViewIfNeeded();
        if (state === "hover") await target.hover();
        if (state === "focus") { await page.keyboard.press("Shift"); await el.focus(); }
        if (state === "active") { await el.hover(); await page.mouse.down(); }
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        const box = await page.locator(t.frame).first().boundingBox();
        const pad = t.pad ?? 8;
        const x = Math.max(0, box.x - pad);
        const clip = { x, y: Math.max(0, box.y - pad), width: Math.min(width - x, box.width + 2 * pad), height: box.height + 2 * pad };
        writeFileSync(join(sdir, `${t.id}.${state}.${theme}.png`), await capture(page, { clip }));
        done.push(`${t.id}.${state}.${theme}`);
      } catch (e) {
        bad++;
        console.error(`FAIL state ${t.id} ${state} ${theme}: ${e.message.split("\n")[0]}`);
      } finally {
        await page.close();
      }
    }
    await ctx.close();
  }
  // A sheet per target: states across, light above dark, each labelled.
  const page = await browser.newPage();
  for (const t of STATE_TARGETS) {
    const cells = THEMES.map((theme) => STATES.map((state) => {
      const f = join(sdir, `${t.id}.${state}.${theme}.png`);
      return done.includes(`${t.id}.${state}.${theme}`) ? { label: `${state} · ${theme}`, b64: readFileSync(f).toString("base64") } : null;
    }));
    const url = await page.evaluate(async (cells) => {
      const rows = [];
      for (const row of cells) rows.push(await Promise.all(row.map(async (c) => {
        if (!c) return null;
        const img = new Image();
        img.src = `data:image/png;base64,${c.b64}`;
        await img.decode();
        return { img, label: c.label };
      })));
      const gap = 16, lh = 28;
      const w = Math.max(1, ...rows.flat().filter(Boolean).map((c) => c.img.width));
      const h = Math.max(1, ...rows.flat().filter(Boolean).map((c) => c.img.height));
      const c = document.createElement("canvas");
      c.width = gap + (w + gap) * rows[0].length;
      c.height = gap + (h + lh + gap) * rows.length;
      const g = c.getContext("2d");
      g.fillStyle = "#888"; g.fillRect(0, 0, c.width, c.height);
      g.font = "20px sans-serif";
      rows.forEach((row, i) => row.forEach((cell, j) => {
        const x = gap + j * (w + gap), y = gap + i * (h + lh + gap);
        g.fillStyle = "#fff"; g.fillText(cell ? cell.label : "missing", x, y + 20);
        if (cell) g.drawImage(cell.img, x, y + lh);
      }));
      return c.toDataURL("image/png");
    }, cells);
    writeFileSync(join(sdir, `${t.id}.png`), Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  }
  await page.close();
  const rows = STATE_TARGETS.map((t) => `| ${t.title} | \`${t.path}\` | ${t.ref ? `compare [${t.ref}](${t.ref}.png)` : ""} | [sheet](${t.id}.png) · ${THEMES.flatMap((th) => STATES.map((st) => `[${st} ${th}](${t.id}.${st}.${th}.png)`)).join(" · ")} |`);
  writeFileSync(join(sdir, "README.md"), `# Interaction states at githost ${sha.slice(0, 12)}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.mjs\` (\`--states\` for these alone): 1440 wide (390 where the target says so) at 2x, light and dark; each target at rest, hovered, keyboard-focused and active (mouse held down), cropped to its frame. The sheets put the states across, light above dark. Check each against [CHECKLIST.md](../../CHECKLIST.md) "States".\n\n| Target | Page | Reference | Crops |\n|---|---|---|---|\n${rows.join("\n")}\n`);
  console.error(`${done.length} state crops in ${sdir}${bad ? `, ${bad} failed` : ""}`);
  return bad;
}

/**
 * Dense text rows, up close: for each ROW_TARGETS page, one load per theme, width and scale, then
 * the first ROWS_PER_TARGET rows, each scrolled to the middle and cut out of a screencast frame
 * (capture with a clip). Writes rows/<id>.<n>.<theme>.<width>@<scale>x.png and rows/README.md.
 */
async function rowShots(dir, sessionId, sha, all) {
  const rdir = join(dir, "rows");
  mkdirSync(rdir, { recursive: true });
  let bad = 0;
  const done = [];
  for (const scale of SCALES) for (const theme of THEMES) for (const width of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, deviceScaleFactor: scale, colorScheme: theme, reducedMotion: "reduce" });
    await ctx.addCookies([{ name: "githost_session", value: sessionId, url: BASE }]);
    for (const t of ROW_TARGETS.filter((t) => !ROW_IDS || ROW_IDS.includes(t.id))) {
      const path = all.find((s) => s.id === t.shot)?.path;
      const page = await ctx.newPage();
      try {
        if (!path) throw new Error(`no shot "${t.shot}"`);
        await page.goto(BASE + path, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        await page.mouse.move(width - 1, 1);
        // Sticky headers would cover a row scrolled under them.
        await page.evaluate(() => { for (const el of document.querySelectorAll("body *")) if (getComputedStyle(el).position === "sticky") el.style.position = "static"; });
        const rows = page.locator(t.rows);
        const n = Math.min(ROWS_PER_TARGET, await rows.count());
        if (!n) throw new Error(`no rows match ${t.rows}`);
        for (let i = 0; i < n; i++) {
          const row = rows.nth(i);
          await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
          const box = await row.boundingBox();
          const pad = 6;
          const name = `${t.id}.${i + 1}.${theme}.${width}@${scale}x.png`;
          writeFileSync(join(rdir, name), await capture(page, { clip: { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad } }));
          done.push(name);
        }
      } catch (e) {
        bad++;
        console.error(`FAIL rows ${t.id} ${theme} ${width} @${scale}x: ${e.message.split("\n")[0]}`);
      } finally {
        await page.close();
      }
    }
    await ctx.close();
  }
  const rows = ROW_TARGETS.filter((t) => !ROW_IDS || ROW_IDS.includes(t.id)).map((t) => `| ${t.title} | \`${t.rows}\` | ${done.filter((f) => f.startsWith(`${t.id}.`)).map((f) => `[${f.slice(t.id.length + 1, -4)}](${f})`).join(" · ")} |`);
  writeFileSync(join(rdir, "README.md"), `# Dense rows at githost ${sha.slice(0, 12)}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.mjs --rows\`: the first ${ROWS_PER_TARGET} rows of each page, light and dark, 1440 and 390, at ${SCALES.map((s) => `${s}x`).join(" and ")}, each cut out of one screencast frame. Check text on its baseline, marks beside names, and each row's rhythm.\n\n| Rows | Selector | Crops (row.theme.width@scale) |\n|---|---|---|\n${rows.join("\n")}\n`);
  console.error(`${done.length} row crops in ${rdir}${bad ? `, ${bad} failed` : ""}`);
  return bad;
}

/** The README's three images, as WebP (Chrome's canvas encodes them; no image library needed), and their captions' SHAs. */
async function readmeImages(dir, sha) {
  const page = await browser.newPage();
  const webp = async (from, to, maxHeight) => {
    const b64 = readFileSync(join(dir, from)).toString("base64");
    const url = await page.evaluate(async ({ b64, maxHeight }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = Math.min(img.height, maxHeight ?? img.height);
      c.getContext("2d").drawImage(img, 0, 0);
      return c.toDataURL("image/webp", 0.85);
    }, { b64, maxHeight });
    writeFileSync(join(root, "docs/screenshots", to), Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  };
  await webp("needs-you.light.1440.png", "needs-you.light.1440.webp");
  await webp("review-approved.dark.1440.png", "review.dark.1440.webp", 1100);
  await webp("needs-you.light.390.png", "needs-you.light.390.webp");
  await page.close();
  const readme = join(root, "README.md");
  const text = readFileSync(readme, "utf8");
  const [before, rest] = [text.slice(0, text.indexOf("## What it looks like")), text.slice(text.indexOf("## What it looks like"))];
  const end = rest.indexOf("\n## ", 1);
  const section = rest.slice(0, end).replace(/\n> \*\*Earlier build\.\*\*[^]*?\n\n/, "\n").replace(/githost `[0-9a-f]{7,12}`/g, `githost \`${sha.slice(0, 7)}\``);
  writeFileSync(readme, before + section + rest.slice(end));
  console.error("README images and captions refreshed");
}

function writeReadme(dir, list, sha, dirty) {
  const rows = list.map((s) => `| ${s.title} | \`${s.path.replace(/\|/g, "%7C")}\` | ${THEMES.flatMap((t) => WIDTHS.map((w) => `[${t} ${w}](${s.id}.${t}.${w}.png)`)).join(" · ")} |`);
  writeFileSync(join(dir, "README.md"), `# UI screenshots at githost ${sha.slice(0, 12)}${dirty ? " (with uncommitted apps/web changes)" : ""}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.mjs\`: seeded with \`scripts/seed-demo.mjs\`, signed in as the seeded human administrator, full page, light and dark, 1440 and 390 wide. Critique: [CRITIQUE.md](CRITIQUE.md); checklist: [../CHECKLIST.md](../CHECKLIST.md).\n\n| Page | URL | Shots |\n|---|---|---|\n${rows.join("\n")}\n`);
}

async function post(path, body) {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`POST ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
}

/** Commits the shot list needs, found through the API: the migration commit and the merge of the merged review. */
/** The search queue indexes atlas's main a little after the seed pushes; shoot search once it has. */
async function waitForIndex(cookie) {
  const until = Date.now() + 90_000;
  let last = "";
  while (Date.now() < until) {
    const r = await fetch(`${BASE}/api/v3/search/code?q=${encodeURIComponent("repo:atlas forward")}`, { headers: { cookie, accept: "application/json" } }).catch((e) => ({ ok: false, status: String(e) }));
    if (r.ok) {
      const b = await r.json();
      if (b.total_count > 0 && !b.incomplete_results) return console.error("search index ready");
      last = `total_count ${b.total_count}, incomplete ${b.incomplete_results}`;
    } else last = `status ${r.status}`;
    await new Promise((res) => setTimeout(res, 2000));
  }
  console.error(`WARN search index not ready after 90 s (${last}); the search shots will show an empty index`);
}

async function findCommits(seed, cookie) {
  const get = async (p) => { const r = await fetch(BASE + p, { headers: { cookie } }); if (!r.ok) throw new Error(`GET ${p} -> ${r.status}`); return r.json(); };
  const [migration] = await get(`/api/repos/atlas/commits?ref=${encodeURIComponent("agents/migration/billing-regions")}&limit=1`);
  const merged = (await get(`/api/repos/atlas/reviews/${seed.reviews.readme}`)).mergedOid;
  return { migration: migration.oid, merged };
}

function freePort() {
  return new Promise((ok) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
}
