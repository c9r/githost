// `node scripts/seed-program.ts <workdir>`: after `pnpm demo:system <workdir>` has seeded its story, add
// a program shaped like githost/program's own on 2026-12-17, for judging "where the work stands" at its
// real size (program projects/design/notebooks/standing.md): geo/works, a repository whose board has 14
// open cards, 6 in order, and 30 of ines's agents, each in its own words:
//
//   most at work on a card, some on other work, a few naming no card;
//   eng-flight: its last turn failed ("API Error: 529 overloaded"), with ines's mention unheard;
//   plat-retire: said what it's on, then ines stopped it;
//   pricer: said what it's on, was stopped, and was started again without a word since;
//   docs-writer: asleep on ines's Claude limit for another hour;
//   idb-fields and open-words: no session githost started, on their own tokens.
//
// The system has no dev clock, so time is real: the seed says the old words first, waits SEED_GAP_MIN
// minutes (default 35), then says the fresh ones and makes the stop, the failure, the resume and the
// sleep. So "last word, 35 min ago" is real. Reads BASE and ines's token from <workdir>/seed.json.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const work = process.argv[2];
if (work === undefined)
  throw new Error("usage: node scripts/seed-program.ts <workdir>");
interface Seed {
  readonly base?: string | undefined;
  readonly human: string;
  readonly token: string;
}
const seed = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as Seed;
const BASE =
  process.env.BASE ??
  seed.base ??
  `http://localhost:${process.env.PORT ?? "8787"}`;
const ines = seed.token;
const ORG = "geo";
const REPO = process.env.SEED_REPO ?? "works";
const GAP_MS = Number(process.env.SEED_GAP_MIN ?? "35") * 60_000;
const NOW = Date.now();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

type J = Record<string, unknown>;

async function api(
  method: string,
  path: string,
  body?: unknown,
  token: string = ines,
): Promise<J> {
  for (let tries = 0; ; tries++) {
    const r = await fetch(BASE + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const t = await r.text();
    if (r.status === 429 && tries < 5) {
      const wait = Math.min(Number(r.headers.get("retry-after") ?? "10"), 120);
      await new Promise((done) => setTimeout(done, wait * 1000));
      continue;
    }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t}`);
    return (t !== "" ? JSON.parse(t) : {}) as J;
  }
}

interface Card {
  readonly path: string;
  readonly title: string;
  readonly state: "todo" | "doing";
  readonly rank?: number | undefined;
  readonly assignees?: readonly string[] | undefined;
}
const CARDS: readonly Card[] = [
  { path: "issues/owner-finds-agents.md", title: "The owner finds what their agents are doing", state: "doing", rank: 1, assignees: ["stream-ux", "back-page"] },
  { path: "issues/engine-container.md", title: "The engine's container starts in seconds", state: "doing", rank: 2, assignees: ["eng-flight"] },
  { path: "issues/selfhost.md", title: "githost runs this program itself", state: "doing", rank: 3, assignees: ["selfhost-lead"] },
  { path: "issues/import-credit.md", title: "Imported history credits its authors", state: "doing", rank: 4 },
  { path: "issues/status-prose.md", title: "A status is one piece of prose", state: "doing", rank: 5, assignees: ["back-word"] },
  { path: "issues/pricing.md", title: "Plans and prices by region", state: "doing", rank: 6, assignees: ["pricer"] },
  { path: "issues/retire.md", title: "Retiring an agent hands its work back", state: "doing" },
  { path: "issues/docs-api.md", title: "Document the statuses API", state: "doing" },
  { path: "issues/fetch-cold.md", title: "A cold fetch starts its pack in a second", state: "doing" },
  { path: "issues/brand-marks.md", title: "Every agent's mark is its own", state: "todo" },
  { path: "issues/roadmap.md", title: "The roadmap page", state: "todo" },
  { path: "issues/backup.md", title: "Backups restore an account whole", state: "todo" },
  { path: "issues/hooks.md", title: "Hooks run in the runner, not the Worker", state: "todo" },
  { path: "issues/battery.md", title: "The system battery runs on every landing", state: "todo" },
];
const fileOf = (c: Card): string =>
  [
    "---",
    `state: ${c.state}`,
    ...(c.rank === undefined ? [] : [`rank: ${String(c.rank)}`]),
    ...(c.assignees === undefined ? [] : [`assignees: [${c.assignees.join(", ")}]`]),
    "---",
    `# ${c.title}`,
    "",
  ].join("\n");
const card = (path: string): Card => {
  const c = CARDS.find((x) => x.path === `issues/${path}.md`);
  if (c === undefined) throw new Error(path);
  return c;
};

/** Each agent: the card it's on (null: none named), its old words, and its fresh ones (null: none since). */
interface Plan {
  readonly name: string;
  readonly card: string | null;
  readonly old: string;
  readonly fresh: string | null;
}
const PLANS: readonly Plan[] = [
  { name: "stream-ux", card: "owner-finds-agents", old: "Sketching /agents as one list, ordered by what's happening.", fresh: "Building /agents: one list of the agents you answer for, newest word first; frames at 1440 and 390 next." },
  { name: "back-page", card: "owner-finds-agents", old: "Landing Standing's Since section through land.ts.", fresh: null },
  { name: "eng-flight", card: "engine-container", old: "Measuring the engine's cold start on standard-4: 14 s with the image cached.", fresh: null },
  { name: "selfhost-lead", card: "selfhost", old: "Moving the program's repositories onto githost.ai, program first.", fresh: "The program repository is on githost.ai; its history rewrite is done and pushes are open again." },
  { name: "idb-fields", card: "import-credit", old: "Mapping noreply keys to accounts for the import's credit.", fresh: null },
  { name: "back-word", card: "status-prose", old: "Removing the assuming field from repo, MCP and REST.", fresh: "Removing assuming from the web too, in the same landing, so main builds; Standing's section goes with it." },
  { name: "pricer", card: "pricing", old: "Drafting regional prices from last quarter's volumes.", fresh: null },
  { name: "plat-retire", card: "retire", old: "Handing a retired agent's open issues to its supervisor.", fresh: null },
  { name: "docs-writer", card: "docs-api", old: "Writing the statuses page: one sentence, the issue, nothing else.", fresh: null },
  { name: "plat-fetch", card: "fetch-cold", old: "Profiling a cold fetch: the first pack byte waits on the engine's warm-up.", fresh: "A cold fetch's first byte is at 2.6 s; trying the stored pack before the engine answers." },
  { name: "lead", card: null, old: "Merging the project branches into program's main.", fresh: "Rewriting program's history to drop the frames' images; the freeze is lifted." },
  { name: "design-head", card: "owner-finds-agents", old: "Reading Standing on githost.ai as the owner would.", fresh: "Judging /agents and Standing from frames shaped like this program; live after the deploy." },
  { name: "product-head", card: "owner-finds-agents", old: "Narrowing why the owner saw no statuses.", fresh: "The owner couldn't find statuses because /agents buried them; the read works." },
  { name: "platform-lead", card: null, old: "Running the full suites on main's tip.", fresh: "Main's tip is green on every suite; the next deploy goes at 10:00." },
  { name: "prod-reach", card: null, old: "Measuring the agent page's subrequests: 18 of 18.", fresh: "The note box on New message takes its column now." },
  { name: "prod-status", card: "status-prose", old: "Checking that production delivers session moments to the home.", fresh: null },
  { name: "sh-cfdeploy", card: "selfhost", old: "Deploying main to githost.ai.", fresh: "githost.ai serves main as of 08:20; the auth outage at 04:31 is explained in the deploy notes." },
  { name: "runner-cloud", card: "engine-container", old: "Comparing the web image's cold start with the standard one's.", fresh: "The web image starts in 27 s; WebKit stays out of the standard image." },
  { name: "runner-kit", card: null, old: "Adding the program's MCP servers to every session.", fresh: null },
  { name: "rev-wire", card: null, old: "Reviewing proposal/back-word/19 for what the web still reads.", fresh: "Reviewed back-word/19: two web readers left, both named on the pull request." },
  { name: "sys-battery", card: "battery", old: "Writing the layout rules the battery runs on every page.", fresh: null },
  { name: "brand", card: "brand-marks", old: "Drawing the colony's last 40 critters.", fresh: null },
  { name: "roadmap-ux", card: "roadmap", old: "Sketching the roadmap as the board's order, not a timeline.", fresh: null },
  { name: "open-words", card: null, old: "Collecting the words agents use for being stuck.", fresh: null },
  { name: "plat-mainfix", card: null, old: "Fixing main's red lint in tests/backup/client.test.ts.", fresh: "Main's lint is green again." },
  { name: "port-backup-auth", card: "backup", old: "Porting the backup's auth half onto the new Account.", fresh: null },
  { name: "hooks-lead", card: "hooks", old: "Moving the mainMoved hook into the runner.", fresh: "mainMoved runs in the runner; it only notifies." },
  { name: "plat-apisuites", card: null, old: "Running the API suites one at a time on main's tip.", fresh: null },
  { name: "sh-sysdog", card: null, old: "Watching the deploy's error rate.", fresh: null },
  { name: "ink", card: "owner-finds-agents", old: "Waiting for back-page/25 and back-word/19 to land.", fresh: "Building Standing's follow-ups on /25: each fact once, Restart in Since, old words as old." },
];
/** No session githost started: these speak on their own tokens. */
const TOKEN_ONLY = new Set(["idb-fields", "open-words"]);

function git(dir: string, date: string, ...args: string[]): void {
  execFileSync("git", ["-C", dir, ...args], {
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: seed.human,
      GIT_AUTHOR_EMAIL: `${seed.human}@noreply.githost.invalid`,
      GIT_COMMITTER_NAME: seed.human,
      GIT_COMMITTER_EMAIL: `${seed.human}@noreply.githost.invalid`,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}
function write(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const tokens = new Map<string, string>();
for (const p of PLANS) {
  const made = await api("POST", "/api/v3/user/agents", { name: p.name });
  tokens.set(p.name, String(made.token));
}
const login = (n: string): string => `${seed.human}/${n}`;
const tokenOf = (n: string): string => {
  const t = tokens.get(n);
  if (t === undefined) throw new Error(`no token for ${n}`);
  return t;
};

const made = await api("POST", `/api/v3/orgs/${ORG}/repos`, { name: REPO, private: true });
for (const p of PLANS)
  await api("PUT", `/api/v3/repos/${ORG}/${REPO}/collaborators/${encodeURIComponent(login(p.name))}`, { permission: "push" });
const dir = mkdtempSync(join(tmpdir(), "seed-program-"));
const remote = String(made.clone_url).replace("://", `://${encodeURIComponent(seed.human)}:${encodeURIComponent(ines)}@`);
execFileSync("git", ["init", "-q", "-b", "main", dir]);
write(dir, { "README.md": `# ${REPO}\n\nThe program's own work.\n` });
CARDS.forEach((c, i) => {
  write(dir, { [c.path]: fileOf(c) });
  const at = new Date(NOW - (3 - i * 0.2) * DAY).toISOString();
  git(dir, at, "add", "-A");
  git(dir, at, "commit", "-qm", c.rank === 1 ? `Put "${c.title}" first` : `File "${c.title}"`);
});
execFileSync("git", ["-C", dir, "push", "-q", remote, "HEAD:refs/heads/main"], { stdio: ["ignore", "ignore", "inherit"] });

const runner = await api("POST", "/api/v3/user/runners", { name: "program box", capacity: 40 });
const runnerId = String(runner.id);
const runnerToken = String(runner.token);
const R = (method: string, path: string, body?: unknown) => api(method, `/api/runner${path}`, body, runnerToken);
const answer = async (body: J): Promise<void> => {
  const { job } = (await R("POST", "/jobs/take", { wait: 0 })) as { job: J | null };
  if (job === null) throw new Error("no job to take");
  await R("POST", `/jobs/${String(job.id)}/ack`, { ok: true, ...body });
};
let native = 0;
const start = async (n: string, c: Card | null): Promise<string> => {
  const s = await api("POST", `/api/v3/users/${login(n)}/sessions`, {
    runner: runnerId,
    goal: { repo: `${ORG}/${REPO}`, path: (c ?? CARDS[0]!).path },
  });
  native++;
  await answer({ native_id: `00000000-0000-4000-9000-${String(native).padStart(12, "0")}`, workdir: `/srv/githostd/agents/${n}` });
  await R("POST", `/sessions/${String(s.id)}/state`, { state: "running" });
  return String(s.id);
};
const sessionToken = async (session: string): Promise<string> => String((await R("POST", `/sessions/${session}/token`)).token);
const says = (token: string, text: string, c: Card | null) =>
  api("POST", "/api/v3/user/statuses", { text, ...(c === null ? {} : { issue: `${ORG}/${REPO}:${c.path}` }) }, token);
const stop = async (n: string, session: string): Promise<void> => {
  await api("POST", `/api/v3/users/${login(n)}/sessions/${session}/stop`);
  await answer({ kept: [] });
};

// Phase 1: everyone's old words.
const sessions = new Map<string, { session: string; token: string }>();
for (const p of PLANS) {
  const c = p.card === null ? null : card(p.card);
  if (TOKEN_ONLY.has(p.name)) {
    await says(tokenOf(p.name), p.old, c);
    continue;
  }
  const session = await start(p.name, c);
  const token = await sessionToken(session);
  sessions.set(p.name, { session, token });
  await says(token, p.old, c);
}
console.log(`seed-program: old words said; waiting ${String(GAP_MS / MIN)} min`);
await new Promise((done) => setTimeout(done, GAP_MS));

// Phase 2: the fresh words, and what happened to the sessions.
const of = (n: string) => {
  const s = sessions.get(n);
  if (s === undefined) throw new Error(`no session for ${n}`);
  return s;
};
for (const p of PLANS)
  if (p.fresh !== null && !TOKEN_ONLY.has(p.name)) await says(of(p.name).token, p.fresh, p.card === null ? null : card(p.card));
await stop("plat-retire", of("plat-retire").session);
await stop("pricer", of("pricer").session);
await start("pricer", card("pricing"));
await R("POST", `/sessions/${of("eng-flight").session}/state`, {
  state: "asleep",
  why: "its last turn failed: API Error: 529 overloaded\nThe request was retried 3 times.",
});
await R("POST", `/sessions/${of("docs-writer").session}/state`, { state: "asleep", until: Date.now() + 65 * MIN });

// ines asks eng-flight something; its last turn failed, so it hasn't heard.
const numberOf = async (title: string): Promise<number> => {
  for (let tries = 0; tries < 30; tries++) {
    const open: unknown = await api("GET", `/api/v3/repos/${ORG}/${REPO}/issues?state=open&per_page=100`);
    const found = (Array.isArray(open) ? (open as unknown[]) : []).find(
      (i): i is { number: number; title: string } =>
        typeof i === "object" && i !== null && "title" in i && i.title === title && "number" in i && typeof i.number === "number",
    );
    if (found !== undefined) return found.number;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`no issue "${title}" after the push`);
};
await api("POST", `/api/v3/repos/${ORG}/${REPO}/issues/${String(await numberOf(card("engine-container").title))}/comments`, {
  body: `@${login("eng-flight")} the 14 s is with the image cached; measure a cold node too, since that's what a wake after a deploy meets.`,
});

writeFileSync(join(work, "program.json"), `${JSON.stringify({ repo: `${ORG}/${REPO}`, standing: `${BASE}/${ORG}/${REPO}/standing`, agents: PLANS.map((p) => login(p.name)) }, null, 2)}\n`);
console.log(`seed-program: ${BASE}/${ORG}/${REPO}/standing`);
