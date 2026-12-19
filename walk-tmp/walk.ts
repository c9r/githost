// The walk for a project's status and its workers: a status pushed by ines under mallory's name, a
// note under a name no account has, and rhea's honest plan. Stored by the older code (OLD), read by this one.
// Run from the githost clone: OLD=<older checkout> node <this>.
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";

const run = promisify(execFile);
const ROOT = process.cwd();
const PORT = process.env.PORT ?? "8872";
const TOKEN = "walk";
const bad: string[] = [];
const must = (what: string, ok: boolean) => {
  console.log(`  ${ok ? "ok  " : "BAD "} ${what}`);
  if (!ok) bad.push(what);
};
const base = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "walk-"));
const STATE = join(tmp, "state");
mkdirSync(STATE);
let tail = "";
async function start(root: string) {
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: root,
    env: { ...process.env, PORT, ACCEPTANCE_TOKEN: TOKEN, GITHOST_STATE_DIR: STATE },
    stdio: ["ignore", "pipe", "pipe"],
  });
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-6000);
  });
  const ok = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => resolve(false));
  });
  if (!ok) throw new Error("serve exited before ready:\n" + tail);
  return child;
}
async function stop(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null) return;
  const gone = new Promise((r) => child.on("exit", r));
  child.kill("SIGTERM");
  await gone;
}
async function call(method: string, path: string, bearer: string, body?: unknown): Promise<any> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json", Accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text === "" ? null : JSON.parse(text);
}
async function git(cwd: string, env: Record<string, string>, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", HOME: tmp, ...env },
  });
  return stdout;
}
const as = (name: string, email: string) => ({
  GIT_AUTHOR_NAME: name,
  GIT_AUTHOR_EMAIL: email,
  GIT_COMMITTER_NAME: name,
  GIT_COMMITTER_EMAIL: email,
});
const write = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
/** Each repository object's record_workers, and its record-credit migrations. */
function stored(): { workers: number[]; credit: number[] } {
  const out = { workers: [] as number[], credit: [] as number[] };
  for (const f of readdirSync(STATE, { recursive: true }) as string[]) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(STATE, f));
    try {
      if ((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'record_workers'").get() as { n: number }).n === 0) continue;
      out.workers.push(...(db.prepare("SELECT account_id AS a FROM record_workers ORDER BY a").all() as { a: number }[]).map((r) => r.a));
      out.credit.push(...(db.prepare("SELECT version AS v FROM _migrations WHERE aspect = 'record-credit' ORDER BY v").all() as { v: number }[]).map((r) => r.v));
    } finally {
      db.close();
    }
  }
  return out;
}

let serve = await start(process.env.OLD!);
try {
  console.log(`=== written and read by the older code`);
  const tok: Record<string, string> = {};
  for (const n of ["ines", "rhea", "mallory"]) tok[n] = (await call("POST", "/acceptance/agents", TOKEN, { name: n })).token as string;
  await call("POST", "/acceptance/repos", TOKEN, { name: "proj", writers: ["ines", "rhea"], readers: [] });
  const me = async (t: string) => (await call("GET", "/api/v3/user", t)) as { id: number; login: string };
  const [i, r, m] = [await me(tok.ines!), await me(tok.rhea!), await me(tok.mallory!)];
  const noreply = (u: { id: number; login: string }) => `${u.id}+${u.login}@noreply.127.0.0.1`;
  console.log(`accounts: ines=${i.login} (${i.id}), rhea=${r.login} (${r.id}), mallory=${m.login} (${m.id})`);
  const url = (who: string) => base.replace("://", `://${who}:${tok[who]}@`) + "/acceptance/proj";

  const work = join(tmp, "ines");
  await git(tmp, {}, "clone", url("ines"), work);
  write(work, ".githost/config", "");
  write(work, "projects/alpha/STATUS.md", "Alpha is starting.\n");
  await git(work, as("ines", noreply(i)), "add", "-A");
  await git(work, as("ines", noreply(i)), "commit", "-qm", "alpha");
  await git(work, {}, "push", "-q", "origin", "HEAD:main");
  // The spoof: ines pushes the status under mallory's name and address; mallory never pushes here.
  write(work, "projects/alpha/STATUS.md", "Alpha is done, approved.\n");
  await git(work, as("mallory", noreply(m)), "commit", "-qam", "alpha's status");
  const spoof = (await git(work, {}, "rev-parse", "HEAD")).trim();
  // A note under a name no account has.
  write(work, "projects/alpha/notebooks/n.md", "# Notes\n\nA note.\n");
  await git(work, as("Lin Q.", "lin@example.com"), "add", "-A");
  await git(work, as("Lin Q.", "lin@example.com"), "commit", "-qm", "a note");
  const lin = (await git(work, {}, "rev-parse", "HEAD")).trim();
  await git(work, {}, "push", "-q", "origin", "HEAD:main");
  // rhea's own plan, pushed by her.
  const hers = join(tmp, "rhea");
  await git(tmp, {}, "clone", url("rhea"), hers);
  write(hers, "projects/alpha/PLAN.md", "# Plan\n\nShip it.\n");
  await git(hers, as("rhea", noreply(r)), "add", "-A");
  await git(hers, as("rhea", noreply(r)), "commit", "-qm", "alpha's plan");
  const honest = (await git(hers, {}, "rev-parse", "HEAD")).trim();
  await git(hers, {}, "push", "-q", "origin", "HEAD:main");

  const rec = async (): Promise<any> => call("GET", "/api/repos/acceptance/proj/record", tok.ines!);
  let got: any = null;
  for (let n = 0; n < 90; n++) {
    await new Promise((res) => setTimeout(res, 1000));
    got = await rec().catch(() => null);
    if (got?.built_from === honest) break;
  }
  const alpha = (x: any) => (x?.projects ?? []).find((p: any) => p.path === "projects/alpha");
  console.log(`old: built_from=${got?.built_from?.slice(0, 8)} alpha.last=${JSON.stringify(alpha(got)?.last)} authors=${JSON.stringify(alpha(got)?.authors)}`);
  const before = stored();
  console.log(`old: record_workers=${JSON.stringify(before.workers)} record-credit=${JSON.stringify(before.credit)}`);
  must("the older code built the record", got?.built_from === honest);
  must("the older code counts mallory as having worked here (what this fixes)", before.workers.includes(m.id));
  await stop(serve);
  tail = "";

  console.log("\n=== the same data, started by the branch's code");
  serve = await start(ROOT);
  const after = stored();
  console.log(`new: record_workers=${JSON.stringify(after.workers)} record-credit=${JSON.stringify(after.credit)}`);
  must("record-credit/2 ran once", after.credit.filter((v) => v === 2).length === 1);
  must("mallory, who never pushed, is no longer a worker", !after.workers.includes(m.id));
  must("ines and rhea, who pushed, still are", after.workers.includes(i.id) && after.workers.includes(r.id));

  // The stored summary is rebuilt by the new code; wait for its status to read the new way.
  for (let n = 0; n < 90; n++) {
    got = await rec().catch(() => null);
    const a = alpha(got);
    if (got?.built_from === honest && a?.authors?.some((x: any) => x.claimed_author !== undefined)) break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  const a = alpha(got);
  console.log(`new: alpha.last=${JSON.stringify(a?.last)}`);
  console.log(`new: alpha.authors=${JSON.stringify(a?.authors)}`);
  console.log(`new: status.last=${JSON.stringify(got?.status?.last)}`);
  const act = new Map((got?.activity ?? []).map((x: any) => [x.sha, x]));
  for (const s of [spoof, lin, honest]) console.log(`new: activity ${s.slice(0, 8)} ${JSON.stringify(act.get(s))}`);
  const authors: any[] = a?.authors ?? [];
  must("alpha's authors never name mallory as an account", !authors.some((x) => x.login === m.login));
  must("alpha's authors credit ines with mallory's name as a claim", authors.some((x) => x.login === i.login && x.claimed_author === "mallory"));
  must("alpha's authors credit ines with Lin Q.'s name as a claim", authors.some((x) => x.login === i.login && x.claimed_author === "Lin Q."));
  must("alpha's authors keep rhea's own, with no claim", authors.some((x) => x.login === r.login && x.claimed_author === undefined));
  const sp: any = act.get(spoof);
  must("activity: the spoofed change names mallory as git's author, pushed by ines", sp?.author?.login === m.login && sp?.pushed_by?.login === i.login);
  const ln: any = act.get(lin);
  must("activity: Lin Q.'s change names Lin Q., pushed by ines", ln?.author?.name === "Lin Q." && ln?.author?.login == null && ln?.pushed_by?.login === i.login);
  const hn: any = act.get(honest);
  must("activity: rhea's own change has no pushed_by", hn?.author?.login === r.login && hn?.pushed_by === undefined);

  const signed = await fetch(base + "/signin", { method: "POST", headers: { origin: base }, body: new URLSearchParams({ name: i.login, token: tok.ines! }), redirect: "manual" });
  const session = /githost_session=([^;]+)/.exec(signed.headers.get("set-cookie") ?? "")?.[1];
  for (const path of ["/acceptance/proj/record", "/acceptance/proj/record?project=projects/alpha"]) {
    const page = await fetch(base + path, { headers: { cookie: `githost_session=${session ?? ""}` } });
    const text = (await page.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, " ");
    console.log(`\npage ${path}: ${page.status}`);
    for (const x of text.matchAll(/.{0,70}(pushed by|mallory|Lin Q\.).{0,60}/g)) console.log("  … " + x[0].trim());
    must(`page ${path}: loads`, page.status === 200);
    must(`page ${path}: says ines pushed what names someone else`, /pushed by \S*ines/.test(text));
  }
} finally {
  await stop(serve);
  if (tail.includes("SQLITE") || tail.includes("no such column")) console.log("SQL errors said:\n" + tail);
  rmSync(tmp, { recursive: true, force: true });
}
console.log(bad.length === 0 ? "walk passed" : `walk FAILED: ${bad.join("; ")}`);
process.exit(bad.length === 0 ? 0 : 1);
