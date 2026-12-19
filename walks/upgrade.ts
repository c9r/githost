// events-1's walk, then events-2's: an agent's key ask and comment as the person's Notifications show them, then
// a burst of comments cut off by SIGKILL, and the new code started on the same storage.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const ROOT = process.argv[2] ?? "";
const NEXT = process.argv[3] ?? "";
const STATE = mkdtempSync(process.env["TMPDIR"] + "/walk-state-");
const OUT = process.env["TMPDIR"] + "/walk";
mkdirSync(OUT, { recursive: true });
const { servePort } = await import(ROOT + "/tests/port.ts");
const { claimFirstAdminSession, claimIdp } = await import(ROOT + "/tests/signin/claim.ts");
const port = await servePort("");
const base = `http://127.0.0.1:${String(port)}`;
const idp = await claimIdp(base, ["ines"]);
const code = randomBytes(24).toString("base64url");
let log = "";
let child: ChildProcess | undefined;
let exited: Promise<void> = Promise.resolve();
/** Serve `root`'s code on the one state directory, in a process group of its own. */
async function serve(root: string): Promise<void> {
  const c = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: root,
    detached: true,
    env: { ...process.env, ...idp.env, PORT: String(port), ACCEPTANCE_TOKEN: "t", ADMIN_CLAIM: code, GITHOST_RUNNER_ALLOW_UNISOLATED: "1", GITHOST_STATE_DIR: STATE },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = c;
  exited = new Promise<void>((r) => c.on("exit", () => r()));
  const up = await new Promise<boolean>((resolve) => {
    const seen = (l: string): void => { log += l + "\n"; if (l.includes("runner listening on")) resolve(true); };
    createInterface({ input: c.stdout! }).on("line", seen);
    createInterface({ input: c.stderr! }).on("line", seen);
    void exited.then(() => resolve(false));
  });
  if (!up) throw new Error("serve exited before it listened: " + root);
}
const stop = async (signal: NodeJS.Signals): Promise<void> => {
  if (child?.pid !== undefined) try { process.kill(signal === "SIGKILL" ? -child.pid : child.pid, signal); } catch { /* gone */ }
  await exited;
};
/** What each Repo's storage on disk says: a query's rows, over every object file that has the table. */
const onDisk = (table: string, query: string): string[] =>
  readdirSync(STATE, { recursive: true }).map(String).filter((f) => f.endsWith(".sqlite")).flatMap((f) => {
    try {
      const has = execFileSync("sqlite3", [STATE + "/" + f, `SELECT COUNT(*) FROM sqlite_master WHERE name='${table}'`]).toString().trim();
      return has === "1" ? [execFileSync("sqlite3", [STATE + "/" + f, query]).toString().trim()] : [];
    } catch (e) { return ["unreadable: " + String(e).slice(0, 120)]; }
  });
const call = async (method: string, path: string, token: string, body?: unknown): Promise<any> => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  console.log(`${method} ${path} -> ${String(res.status)}`);
  if (!res.ok) throw new Error(text.slice(0, 800));
  return text === "" ? null : JSON.parse(text);
};
let id = 0;
const tool = async (token: string, name: string, args: unknown): Promise<any> => {
  const a = await call("POST", "/mcp", token, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
  if (a.result === undefined || a.result.isError === true) throw new Error(name + ": " + JSON.stringify(a).slice(0, 800));
  return a.result.structuredContent;
};
try {
  await serve(ROOT);
  const { token: ines, session: cookie } = await claimFirstAdminSession(base, code, "ines");
  await call("POST", "/api/v3/user/repos", ines, { name: "shop", private: true });
  const runner = (await call("POST", "/api/v3/user/runners", ines, { name: "box", capacity: 2 })).token;
  await call("POST", "/api/v3/user/agents", ines, {
    name: "scout",
    grant: { permissions: { contents: "write", issues: "write" }, repositories: ["ines/shop"], budget_usd: 5 },
  });
  await call("PUT", "/api/v3/repos/ines/shop/collaborators/ines%2Fscout", ines, { permission: "push" });
  await tool(ines, "start_agent", { agent: "ines/scout", message: "Look around" });
  let job: any = null;
  for (let i = 0; i < 3 && job === null; i++) job = (await call("POST", "/api/runner/jobs/take", runner, { wait: 20 })).job ?? null;
  if (job === null) throw new Error("no start job");
  await call("POST", `/api/runner/jobs/${job.id}/ack`, runner, { ok: true, native_id: "n1", workdir: "/w" });
  const scout = (await call("POST", `/api/runner/sessions/${job.session}/token`, runner)).token;
  const issue = await call("POST", "/api/v3/repos/ines/shop/issues", ines, { title: "Checkout is slow" });
  const ask = await call("POST", "/api/repos/ines/shop/keys/asks", scout, {
    name: "STRIPE_KEY", where: { hosts: ["api.stripe.com"], headers: [{ header: "authorization", how: "bearer" }], calls: null }, why: "To read the failed charges",
  });
  console.log("ask:", JSON.stringify(ask));
  await call("POST", `/api/v3/repos/ines/shop/issues/${String(issue.number)}/comments`, scout, { body: "It's the tax lookup." });
  let threads: any[] = [];
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
    threads = await call("GET", "/api/v3/notifications", ines);
    if (threads.some((t) => t.reason === "key_ask") && threads.some((t) => t.subject?.title === "Checkout is slow")) break;
  }
  writeFileSync(OUT + "/notifications.json", JSON.stringify(threads, null, 1));
  for (const t of threads) console.log("THREAD", JSON.stringify({ reason: t.reason, tier: t.tier, title: t.subject?.title, unread: t.unread }));
  const page = await fetch(base + "/notifications", { headers: { cookie: "githost_session=" + cookie } });
  const html = await page.text();
  writeFileSync(OUT + "/notifications.html", html);
  console.log("PAGE", page.status, html.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 1800));
  // events-2: a burst, cut off before the old outbox has sent it all.
  let owed = 0;
  let posted = 1;
  const path = `/api/v3/repos/ines/shop/issues/${String(issue.number)}/comments`;
  // Killed while the burst is still being answered, at a different moment each round, until something is owed.
  for (let round = 1; round <= 10 && owed === 0; round++) {
    if (round > 1) await serve(ROOT);
    const answers = Promise.allSettled(Array.from({ length: 24 }, (_, i) => call("POST", path, scout, { body: `burst ${String(round)}.${String(i)}` })));
    await new Promise((r) => setTimeout(r, 60 * round));
    await stop("SIGKILL");
    posted += (await answers).filter((a) => a.status === "fulfilled").length;
    const rows = onDisk("replication_out", "SELECT COUNT(*) FROM replication_out o JOIN replication_cursor c ON c.dest=o.dest WHERE o.seq>c.acked");
    owed = rows.reduce((n, r) => n + (Number(r) || 0), 0);
    console.log(`round ${String(round)}: answered ${String(posted)}, owed on disk ${String(owed)}`, JSON.stringify(onDisk("replication_cursor", "SELECT dest,last_seq,acked FROM replication_cursor")));
  }
  await serve(NEXT);
  const kept = await call("GET", path + "?per_page=100", ines);
  let left: string[] = ["?"];
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
    left = onDisk("stream_held", "SELECT (SELECT COUNT(*) FROM stream_held)||' held, '||(SELECT COUNT(*) FROM stream_behind)||' behind, '||(SELECT COUNT(*) FROM actor_queue WHERE type LIKE 'replication/%')||' queued'");
    if (left.length > 0 && left.every((l) => l === "0 held, 0 behind, 0 queued")) break;
  }
  console.log("after the upgrade:", JSON.stringify(left));
  await call("POST", path, scout, { body: "after the upgrade" });
  await new Promise((r) => setTimeout(r, 5000));
  const feed: any[] = [];
  for (let page = 1; page <= 5; page++) { const got = await call("GET", `/api/v3/repos/ines/shop/events?per_page=100&page=${String(page)}`, ines); feed.push(...got); if (got.length < 100) break; }
  const ids = feed.filter((e) => e.type === "IssueCommentEvent").map((e) => e.id);
  const all = await call("GET", path + "?per_page=100&page=1", ines);
  const all2 = await call("GET", path + "?per_page=100&page=2", ines);
  const total = all.length + all2.length;
  const activity: any[] = onDisk("threads", "SELECT key||' '||unread FROM threads");
  const home = await call("GET", "/api/events", ines);
  writeFileSync(OUT + "/home.json", JSON.stringify(home, null, 1));
  const after = await call("GET", "/api/v3/notifications?all=true", ines);
  writeFileSync(OUT + "/notifications-after.json", JSON.stringify(after, null, 1));
  console.log("answered before the upgrade", posted, "kept", kept.length, "now", total, "; repository feed", ids.length, "unique", new Set(ids).size, "; inbox threads", JSON.stringify(activity));
  console.log("WALK upgrade", owed > 0 && kept.length >= Math.min(posted, 100) && ids.length === total && new Set(ids).size === total && left.every((l) => l === "0 held, 0 behind, 0 queued") ? "ok" : "NOT AS EXPECTED");
  for (const t of after) console.log("THREAD after", JSON.stringify({ reason: t.reason, tier: t.tier, title: t.subject?.title, unread: t.unread, summary: t.summary }));
  const asked = after.find((t) => t.reason === "key_ask");
  const said = after.find((t) => t.subject?.title === "Checkout is slow");
  console.log("WALK events-1", asked?.tier === "ready_for_you" && said?.tier === "in_it" ? "ok" : "NOT AS EXPECTED");
  console.log("replication log lines:", JSON.stringify(log.split("\n").filter((l) => /replication|No policy|Unknown actor-queue|refused/.test(l)).slice(-12)));
  console.log("WALK events-2: owed", owed, "before;", JSON.stringify(left), "after");
} catch (e) {
  console.log("WALK failed:", String(e), "\n", log.slice(-3000));
} finally {
  await stop("SIGTERM");
  await idp.close();
  writeFileSync(OUT + "/serve.log", log);
  rmSync(STATE, { recursive: true, force: true });
}
