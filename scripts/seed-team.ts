// `node scripts/seed-team.ts <workdir>`: seed a running split system (BASE, ADMIN_CLAIM) with one person's team
// of agents at work, for the agents pages (/agents, /agents/tree, an agent's page) to be judged against.
// scripts/demo-team.ts serves and runs it in one command.
//
// The story: mara owns the org harbor and runs a program like githost's own, about 28 agents deep, building
// harbor/host. The names, who started whom and each one's focus are modeled on this program's spawn log (program
// repo projects/design/seed/program-team.json); nothing in it is private. Every state the pages need is in it, made
// by githost's own routes, as an org owner, her agents and their runner would make them:
//
//   chain       mara → lead → heads → workers → a helper (depth 4: agents-routes made routes-tests)
//   sessions    running, asleep, starting, ended, a failed start, unheard (running, taking no deliveries)
//   suspended   keys-door, by mara, with why; budget spent: runner-pool, its session waiting
//   ended       retired (runner-box, keys-web, profile-page) and revoked (rev-authority)
//   crews       ~170 more (SEED_TAIL scales them), to five levels: most finished, some retired, some never started,
//               a few made in the last hour; statuses from two words to a long paragraph, with no link, one or
//               several, into other repositories and into harbor/books, which only mara reads
//   spend       a spread from cents to hundreds; pack-upkeep and architect heavy, pack-upkeep with nothing pushed
//   transcript  lead's session: about 4,300 entries, some 3 MB (SEED_TRANSCRIPT scales it)
//   statuses    each agent's own words, most naming an issue, some saying what their work rests on
//   work        PRs by agents in harbor/host: merged with sizes, one failing checks, one with changes requested
//               twice, two with mara as requested reviewer, a comment and an issue asking mara a question
//   a bad day   harbor/host's main fails its checks with main-fix on it (an issue, its status, a fix open);
//               harbor/program's main fails with nobody on it; runner-pool's budget ran out under runner-cloud;
//               a hundred scratch pull requests in harbor/trials (SEED_TRIALS), a fifth with failing checks
//
// The host stamps what it records with its own clock; seed-team-clock.ts moves those times onto the story's day
// afterwards, from the `clock` this writes (demo-team runs it). Commit dates and reported turns say their own hours. Each step that fails
// warns on stderr and the rest go on. Writes <workdir>/seed.json: mara's token and session, the runner's credential
// and the live sessions, which demo-team.ts reports every minute so the runner reads as up.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claimFirstAdminSession } from "../tests/signin/claim.ts";
import { longTranscript } from "./seed-transcript.ts";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const WORK = resolve(process.argv[2] ?? "");
if (process.argv[2] === undefined)
  throw new Error("usage: node scripts/seed-team.ts <workdir>");
const PERSON = process.env.SEED_ADMIN ?? "mara";
const ORG = "harbor";
const HOST = `${ORG}/host`;
const PROGRAM = `${ORG}/program`;
const TRIALS = `${ORG}/trials`;
/** Not in any agent's grant: only mara reads it. */
const BOOKS = `${ORG}/books`;
const REPOS = [HOST, PROGRAM, TRIALS];

type J = Record<string, unknown>;
interface Who {
  login: string;
  token: string;
}

// Only what this seed writes: demo-team keeps the instance's state beside it, in <workdir>/state.
mkdirSync(WORK, { recursive: true });
rmSync(join(WORK, "host"), { recursive: true, force: true });
rmSync(join(WORK, "seed.json"), { force: true });

// ---- HTTP

async function call(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  raw?: Uint8Array<ArrayBuffer>,
): Promise<J> {
  const send = () =>
    fetch(BASE + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type":
          raw !== undefined ? "application/octet-stream" : "application/json",
      },
      body:
        raw !== undefined
          ? raw
          : body !== undefined
            ? JSON.stringify(body)
            : null,
    });
  let r = await send();
  for (let tries = 0; r.status === 429 && tries < 3; tries++) {
    await r.body?.cancel();
    const wait = Math.min(Number(r.headers.get("retry-after") ?? "5"), 60);
    await new Promise((done) => setTimeout(done, wait * 1000));
    r = await send();
  }
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t}`);
  return (t !== "" ? JSON.parse(t) : {}) as J;
}
let failures = 0;
async function step(what: string, f: () => Promise<void>): Promise<void> {
  try {
    await f();
  } catch (e) {
    failures++;
    console.error(
      `seed-team: ${what}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// ---- Time: the story's day ends now.
const seedNow = process.env.SEED_NOW ?? "";
const T0 = seedNow !== "" ? Date.parse(seedNow) : Date.now();
const M = 60_000;
const ago = (m: number) => new Date(T0 - m * M).toISOString();

// ---- git
const GIT = ((): string => {
  const real = join(
    execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
    "git",
  );
  return existsSync(real) ? real : "git";
})();
const genv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: WORK,
};
const DIR = join(WORK, "host");
const gitAt = (dir: string, ...a: string[]) =>
  execFileSync(GIT, a, {
    cwd: dir,
    env: genv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const git = (...a: string[]) => gitAt(DIR, ...a);
/** Each repository's clone URL, by `owner/name`. */
const cloneUrls = new Map<string, string>();
const authed = (who: Who, repo = HOST) =>
  String(cloneUrls.get(repo)).replace(
    "://",
    `://${encodeURIComponent(who.login)}:${who.token}@`,
  );
function commit(
  who: Who,
  msg: string,
  files: Record<string, string>,
  date: string,
  dir = DIR,
) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  gitAt(dir, "add", "-A");
  const email = who.login.includes("/")
    ? `${who.login}@agents.invalid`
    : `${who.login}@noreply.${new URL(BASE).hostname}`;
  execFileSync(GIT, ["commit", "-qm", msg], {
    cwd: dir,
    env: {
      ...genv,
      GIT_AUTHOR_NAME: who.login,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: who.login,
      GIT_COMMITTER_EMAIL: email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}
function push(who: Who, branch: string, repo = HOST, dir = DIR) {
  gitAt(dir, "remote", "set-url", "origin", authed(who, repo));
  gitAt(dir, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
}

// ---- The team. Order is creation order: a creator always comes before what it made.

interface Member {
  name: string;
  /** Its creator: the person, or another member's name. */
  by: string;
  budget: number;
  display: string;
  /** What it says it's on, in its own words; `issue` is a key of ISSUES. */
  status?: { text: string; issue?: string };
  /** Notional dollars its sessions report. */
  spend: number;
  /** Where it ends up. */
  end:
    | "running"
    | "unheard"
    | "asleep"
    | "starting"
    | "ended"
    | "failed-start"
    | "budget-spent"
    | "suspended"
    | "retired"
    | "revoked";
  goal?: string;
}

const P = PERSON;
const TEAM: Member[] = [
  {
    name: "lead",
    by: P,
    budget: 6000,
    display: "Program lead",
    spend: 212.4,
    end: "running",
    goal: "first",
    status: {
      text: "Putting the agents pages first, judged by how they look with a real team on them, since tests can't say whether a person sees what went wrong: design-chief leads them, and platform-head's step 3 feeds their listing row.",
      issue: "first",
    },
  },
  {
    name: "platform-head",
    by: "lead",
    budget: 1000,
    display: "Platform rebuild",
    spend: 96.1,
    end: "running",
    goal: "floor",
    status: {
      text: "Landing the object floor in order: schema check once per wake, then the queue, then rate buckets in memory.",
      issue: "floor",
    },
  },
  {
    name: "floor-schema",
    by: "platform-head",
    budget: 150,
    display: "Schema once per wake",
    spend: 41.8,
    end: "ended",
    goal: "floor",
    status: {
      text: "Done: each object checks its schema once when it wakes, 1 row read instead of 21 to 203 per request.",
      issue: "floor",
    },
  },
  {
    name: "floor-queue",
    by: "platform-head",
    budget: 150,
    display: "Queues that coalesce",
    spend: 63.5,
    end: "running",
    goal: "floor",
    status: {
      text: "Two queue tests fail on my branch: a second trigger while one is pending still writes a row. Fixing the claim in memory, which holds as long as the alarm stays the queue's only consumer.",
      issue: "floor",
    },
  },
  {
    name: "floor-rate",
    by: "platform-head",
    budget: 120,
    display: "Rate buckets in memory",
    spend: 28.2,
    end: "asleep",
    goal: "floor",
    status: {
      text: "Merged. Asked platform-head whether role askers move with this step; moving them with the next one unless it says otherwise.",
      issue: "floor",
    },
  },
  {
    name: "agents-routes",
    by: "platform-head",
    budget: 150,
    display: "Agents routes",
    spend: 54.9,
    end: "running",
    goal: "listing",
    status: {
      text: "The listing row is ready for mara's review. I started routes-tests to hold its reads to 110 rows a page, sized on the bet that nobody reads more than 100 agents at once.",
      issue: "listing",
    },
  },
  {
    name: "routes-tests",
    by: "agents-routes",
    budget: 40,
    display: "Row budget tests",
    spend: 6.3,
    end: "unheard",
    goal: "listing",
    status: {
      text: "Writing the row-ceiling test for GET /user/agents against a team of 300.",
      issue: "listing",
    },
  },
  {
    name: "design-chief",
    by: "lead",
    budget: 900,
    display: "Design lead",
    spend: 88.7,
    end: "running",
    goal: "first",
    status: {
      text: "Holding /agents to the target shot: what's ready for you, then what's going wrong, then what merged, then the team.",
      issue: "first",
    },
  },
  {
    name: "team-pages",
    by: "design-chief",
    budget: 200,
    display: "Team pages",
    spend: 71.2,
    end: "running",
    goal: "first",
    status: {
      text: "First piece merged; the tree in path order is up for mara's review.",
      issue: "first",
    },
  },
  {
    name: "agent-page",
    by: "design-chief",
    budget: 200,
    display: "An agent's page",
    spend: 79.6,
    end: "running",
    goal: "agentpage",
    status: {
      text: "Reworking the page after design-chief's second round: spend sits beside what merged, not under it, reading spend since the last merge from the listing row, which should carry it by the time this merges.",
      issue: "agentpage",
    },
  },
  {
    name: "standing-move",
    by: "design-chief",
    budget: 150,
    display: "Standing's move",
    spend: 22.4,
    end: "asleep",
    goal: "standing",
    status: {
      text: "Asked mara whether Standing keeps the repository's checks; going ahead with the redirect and moving the checks summary onto the repository page.",
      issue: "standing",
    },
  },
  {
    name: "team-seed",
    by: "design-chief",
    budget: 60,
    display: "Team seed",
    spend: 0,
    end: "starting",
    goal: "first",
  },
  {
    name: "issues-cold",
    by: "design-chief",
    budget: 5,
    display: "Cold issues trial",
    spend: 0.4,
    end: "failed-start",
  },
  {
    name: "architect",
    by: "lead",
    budget: 600,
    display: "Architecture",
    spend: 318.5,
    end: "asleep",
    goal: "design",
    status: {
      text: "The design is merged; the rebuild steps have it, and I answer when one asks what a mechanism's budget means.",
      issue: "design",
    },
  },
  {
    name: "bounds-audit",
    by: "architect",
    budget: 80,
    display: "Table bounds",
    spend: 33.1,
    end: "ended",
    goal: "design",
    status: {
      text: "Every table has its bound in bounds.md; three are rewritten on a timer and say which step fixes them.",
      issue: "design",
    },
  },
  {
    name: "pack-upkeep",
    by: "lead",
    budget: 400,
    display: "Pack upkeep",
    spend: 184.6,
    end: "running",
    goal: "packs",
    status: {
      text: "Retrying the full repack build, on the bet that the engine's container has 4 GB and nothing else writes packs while upkeep runs: the incremental step still rebuilds every root on a busy repository.",
      issue: "packs",
    },
  },
  {
    name: "row-meter",
    by: "lead",
    budget: 400,
    display: "Row meter",
    spend: 117.3,
    end: "running",
    goal: "rows",
    status: {
      text: "The counter is merged; now finding which routes rise with history under serve:system.",
      issue: "rows",
    },
  },
  {
    name: "product-head",
    by: "lead",
    budget: 300,
    display: "Requirements",
    spend: 64.0,
    end: "asleep",
    goal: "spendq",
    status: {
      text: "Asked mara whether a stopped agent's spend counts against her day; writing the budget requirement as if it does, since she paid for it either way.",
      issue: "spendq",
    },
  },
  {
    name: "runner-cloud",
    by: "lead",
    budget: 600,
    display: "Runners lead",
    spend: 142.9,
    end: "running",
    goal: "hosted",
    status: {
      text: "Hosted sessions count spend from Claude's answers now; runner-pool is out of budget and I'm deciding whether to fund it.",
      issue: "hosted",
    },
  },
  {
    name: "runner-hosted",
    by: "runner-cloud",
    budget: 150,
    display: "Hosted runner",
    spend: 96.8,
    end: "running",
    goal: "hosted",
    status: {
      text: "Counting a streamed answer that's cut off on its way, at a token per three characters.",
      issue: "hosted",
    },
  },
  {
    name: "runner-pool",
    by: "runner-cloud",
    budget: 30,
    display: "Warm engines",
    spend: 30.4,
    end: "budget-spent",
    goal: "hosted",
    status: {
      text: "An engine kept warm starts an agent in two seconds, not twenty. Two agents starting at once can still be handed the same one.",
      issue: "hosted",
    },
  },
  {
    name: "runner-box",
    by: "runner-cloud",
    budget: 120,
    display: "Container sizes",
    spend: 58.0,
    end: "retired",
    goal: "hosted",
    status: {
      text: "standard-2 fits githost's own build with room; standard-1 runs out of memory linking the engine.",
      issue: "hosted",
    },
  },
  {
    name: "keys-lead",
    by: "lead",
    budget: 400,
    display: "Keys lead",
    spend: 77.5,
    end: "asleep",
    goal: "keys",
    status: {
      text: "mara stopped keys-door for a key in a fixture; I've written how to take it out of the branch's history, ready for her to look at.",
      issue: "keys",
    },
  },
  {
    name: "keys-door",
    by: "keys-lead",
    budget: 120,
    display: "Key swap at the door",
    spend: 49.2,
    end: "suspended",
    goal: "keys",
    status: {
      text: "Swapping the saved key into outbound requests at the door; the agent never sees it.",
      issue: "keys",
    },
  },
  {
    name: "keys-web",
    by: "keys-lead",
    budget: 90,
    display: "Keys pages",
    spend: 37.7,
    end: "retired",
    goal: "keys",
    status: {
      text: "The saved keys page is merged: each key says where it may be used and when it was last.",
      issue: "keys",
    },
  },
  {
    name: "hooks-lead",
    by: "lead",
    budget: 300,
    display: "Workflows lead",
    spend: 12.6,
    end: "asleep",
    status: {
      text: "Sketching the workflow file's triggers against the queue as MECHANISMS.md designs it; I build on step 6 once it lands.",
    },
  },
  {
    name: "profile-page",
    by: "lead",
    budget: 80,
    display: "Profile fix",
    spend: 9.8,
    end: "retired",
    status: {
      text: "Fixed: a public person's profile shows signed out instead of Not found.",
    },
  },
  {
    name: "rev-authority",
    by: P,
    budget: 0,
    display: "Authority review",
    spend: 0,
    end: "revoked",
  },
  // mara's own, so what goes wrong with them is told to her: a budget run out, a start that failed.
  {
    name: "scout",
    by: P,
    budget: 3,
    display: "Issue scout",
    spend: 3.2,
    end: "budget-spent",
    status: {
      text: "Surveyed the open issues for duplicates: three look like one queue bug, and I've listed them on the floor issue.",
      issue: "floor",
    },
  },
  {
    name: "docs-sweep",
    by: P,
    budget: 5,
    display: "Docs sweep",
    spend: 0,
    end: "failed-start",
  },
  // On harbor/host's red main: it opened the issue, says so in its status, and has a fix open.
  {
    name: "main-fix",
    by: "platform-head",
    budget: 60,
    display: "Main's checks",
    spend: 7.9,
    end: "running",
    status: {
      text: "main has failed its system tests since the ready-for-you page merged: the /agents test still looks for the old roster. My fix updates the test, and its checks are running.",
      issue: "mainred",
    },
  },
];

// ---- Issues in harbor/host (opened by `by`; `ask` mentions mara).
const ISSUES: Record<string, { by: string; title: string; body: string }> = {
  first: {
    by: "lead",
    title: "The agents pages, first",
    body: "The agents pages are the program's first priority. A person who delegated work needs to see what their agents have ready for them, what's going wrong, what merged and whether the spend is buying anything.\n\n- [x] Listing row (agents-routes)\n- [ ] /agents: ready for you, going wrong, merged, the team\n- [ ] /agents/tree in path order\n- [ ] An agent's page",
  },
  floor: {
    by: "platform-head",
    title: "Rebuild step 1–3: the object floor",
    body: "Schema checked once per wake, queues that coalesce by (kind, key), rate buckets in memory. MECHANISMS.md §0 has the budget: ≤ 2 R and 0 W of overhead per request.",
  },
  listing: {
    by: "agents-routes",
    title: "Reading agents as a team: the listing row",
    body: "One row per agent in its owner's account, pushed on change: who, state on three axes, newest status, spend. The list, the tree and a subtree are each one range read.",
  },
  agentpage: {
    by: "design-chief",
    title: "An agent's page: what it's doing, what's new, spend and controls",
    body: "The page answers: what is it on and why, what did it land, what has it ready for me, and is its spend buying anything.",
  },
  standing: {
    by: "design-chief",
    title: "Move Standing's information onto the pages it belongs to",
    body: "Standing duplicates the agents pages and the repository's checks. Each fact moves to where a person looks for it.",
  },
  design: {
    by: "architect",
    title: "The design githost is rebuilt from",
    body: "Ten mechanisms on one floor, each with its budget in rows and subrequests.",
  },
  packs: {
    by: "pack-upkeep",
    title: "Pack maintenance rebuilds every root on each push",
    body: "On a busy repository each push triggers a reclaim that walks every root. It should keep a cursor and do one bounded step per alarm.",
  },
  rows: {
    by: "row-meter",
    title: "Count rows read and written per invocation",
    body: "Each route declares (R, W) beside its subrequests; the counter fails a use over its ceiling or one that grows with history.",
  },
  spendq: {
    by: "product-head",
    title: "Does a stopped agent's spend count against the person's day?",
    body: `@${P} a question for you: when you stop an agent, what it spent today still shows on its row. Should "spent today" on /agents count it against your day, or only agents that are still at work?\n\nI'd count it: you paid for it whether or not it's stopped. I'm writing the budget requirement in product/requirements.md that way; say if you see it otherwise and I'll change it.`,
  },
  hosted: {
    by: "runner-cloud",
    title: "Run agents in githost's own containers",
    body: "Hosted sessions: their spend counted from Claude's answers, sizes that fit our own build, and engines kept warm so an agent starts at once.",
  },
  keys: {
    by: "keys-lead",
    title: "Secrets: agents use a key they never see",
    body: "Store, scope and audit keys; swap them into requests at the door.",
  },
};

// ---- Pull requests in harbor/host.
interface Pr {
  key: string;
  by: string;
  branch: string;
  title: string;
  body: string;
  files: Record<string, string>;
  /** Minutes before now it was pushed. */
  m: number;
  merge?: string;
  checks?: "success" | "failure" | "pending";
  reviewers?: string[];
  issue?: string;
}
const lines = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join("\n") + "\n";

const PRS: Pr[] = [
  {
    key: "schema",
    by: "floor-schema",
    branch: "floor/schema-once",
    m: 420,
    merge: "platform-head",
    checks: "success",
    issue: "floor",
    title: "Check each object's schema once per wake",
    body: "Each Durable Object read `_schema` on every request: 21 to 203 rows per request by object. Now it reads one row when it wakes and holds the version in memory.\n\nMeasured under serve:system, 500 requests to a repository object: rows read per request 47 → 2. Closes the first item of #2.",
    files: {
      "packages/floor/src/schema.ts":
        '/** The build\'s schema version, checked once per wake. */\nexport const VERSION = 41;\n\nlet checked: number | null = null;\n\nexport function ensureSchema(sql: SqlStorage): void {\n  if (checked === VERSION) return;\n  const row = sql.exec("SELECT version FROM _schema").toArray()[0];\n  if (row?.version !== VERSION) migrate(sql, Number(row?.version ?? 0));\n  checked = VERSION;\n}\n\ndeclare function migrate(sql: SqlStorage, from: number): void;\n',
      "packages/floor/test/schema.test.ts": lines(24, (i) =>
        i === 0
          ? 'import { test } from "node:test";'
          : `// case ${i}: a wake reads one row`,
      ),
    },
  },
  {
    key: "rate",
    by: "floor-rate",
    branch: "floor/rate-memory",
    m: 300,
    merge: "platform-head",
    checks: "success",
    issue: "floor",
    title: "Keep rate buckets in object memory, not rows",
    body: "A rate-limit charge wrote 2–7 rows per request. Buckets now live in the object's memory; losing one on eviction errs generous, at most once per wake.\n\nRows written per request on /api/v3/repos: 5.1 → 0.",
    files: {
      "packages/floor/src/rate.ts":
        "/** A token bucket held in memory: refilled by elapsed time, never written. */\nexport class Bucket {\n  constructor(private size: number, private perSecond: number, private left = size, private at = Date.now()) {}\n  take(now = Date.now()): boolean {\n    this.left = Math.min(this.size, this.left + ((now - this.at) / 1000) * this.perSecond);\n    this.at = now;\n    if (this.left < 1) return false;\n    this.left -= 1;\n    return true;\n  }\n}\n",
    },
  },
  {
    key: "meter",
    by: "row-meter",
    branch: "meter/count-rows",
    m: 260,
    merge: "lead",
    checks: "success",
    issue: "rows",
    title: "Count rows read and written per invocation under serve:system",
    body: "Sums `cursor.rowsRead` and `rowsWritten` per fetch, alarm, WebSocket message and RPC, and fails a use over the ceiling its route declares.\n\nFirst run: 4 routes over their ceilings, listed in rows.md.",
    files: {
      "scripts/row-meter.ts": lines(60, (i) =>
        i === 0
          ? "// Counts rows per invocation under serve:system."
          : `export const ceiling${i} = { r: ${i * 3}, w: ${i % 4} };`,
      ),
    },
  },
  {
    key: "pages1",
    by: "team-pages",
    branch: "agents/ready-for-you",
    m: 140,
    merge: "design-chief",
    checks: "success",
    issue: "first",
    title: "/agents: what's ready for you first, then what's going wrong",
    body: "The page now opens on what's ready for you (a review, a question, a stop only you can lift), then what's going wrong, then what merged. The team follows.\n\nShots at 1440 in dark and light, and at 390, are in the checks' artifacts.",
    files: {
      "apps/web/src/pages/agents/index.astro":
        '---\nimport ReadyForYou from "../../components/agents/ReadyForYou.astro";\nimport GoingWrong from "../../components/agents/GoingWrong.astro";\nimport Landed from "../../components/agents/Landed.astro";\nimport Team from "../../components/agents/Team.astro";\n---\n<ReadyForYou />\n<GoingWrong />\n<Landed />\n<Team />\n',
      "apps/web/src/components/agents/ReadyForYou.astro": lines(48, (i) =>
        i === 0
          ? "---\n// What an agent asks of the reader, in its own words, with where to answer."
          : `<li data-ask="${i}"></li>`,
      ),
    },
  },
  {
    key: "hosted",
    by: "runner-hosted",
    branch: "hosted/count-answers",
    m: 200,
    merge: "runner-cloud",
    checks: "success",
    issue: "hosted",
    title: "Count a hosted session's spend from Claude's answers",
    body: "In githost's containers each answer is counted as it passes on its way back; the plugin's reports say only what the session is doing. An agent can change what its plugin says, not Claude's answer.",
    files: {
      "apps/engine/src/spend.ts": lines(36, (i) =>
        i === 0
          ? "// A hosted session's spend, from Claude's own answers."
          : `  // turn ${i}`,
      ),
    },
  },
  {
    key: "design",
    by: "architect",
    branch: "design/mechanisms",
    m: 380,
    merge: "lead",
    checks: "success",
    issue: "design",
    title: "MECHANISMS.md: ten mechanisms and their budgets",
    body: "The design the rebuild follows: each mechanism says what GitHub calls it, what it reads and writes per use, and what bounds it. ≤ 1,000 W and ≤ 50,000 R per active agent-hour.",
    files: {
      "docs/MECHANISMS.md": lines(140, (i) =>
        i === 0
          ? "# Mechanisms"
          : i % 20 === 0
            ? `\n## ${i / 20}. Mechanism`
            : `Line ${i} of the design.`,
      ),
    },
  },
  {
    key: "keysweb",
    by: "keys-web",
    branch: "keys/saved-page",
    m: 600,
    merge: "keys-lead",
    checks: "success",
    issue: "keys",
    title: "Saved keys: where each may be used, and when it last was",
    body: "The settings page for saved keys: each key with the hosts it may reach, who may use it, and its last use (hourly).",
    files: {
      "apps/web/src/pages/settings/keys.astro": lines(52, (i) =>
        i === 0 ? "---\n// Saved keys." : `<tr data-key="${i}"></tr>`,
      ),
    },
  },
  {
    key: "profile",
    by: "profile-page",
    branch: "fix/public-profile",
    m: 540,
    merge: "lead",
    checks: "success",
    title: "A public person's profile reads signed out, not Not found",
    body: "Signed out, `/<login>` answered 404 for a public person because the page asked for their private repositories first. It asks for public ones when nobody is signed in.",
    files: {
      "apps/web/src/pages/[login].astro":
        "---\nconst viewer = Astro.locals.viewer;\nconst repos = viewer === null ? await publicRepos(login) : await reposFor(viewer, login);\n---\n",
    },
  },
  // Open.
  {
    key: "queue",
    by: "floor-queue",
    branch: "floor/queue-coalesce",
    m: 35,
    checks: "failure",
    issue: "floor",
    title: "Coalesce queued messages by kind and key",
    body: "A queued row is one per (kind, key) pending: a second trigger while one is pending writes nothing. Claims live in memory; attempts are written only on failure.",
    files: {
      "packages/floor/src/queue.ts": lines(70, (i) =>
        i === 0 ? "// One pending row per (kind, key)." : `  // step ${i}`,
      ),
      "packages/floor/test/queue.test.ts": lines(
        30,
        (i) => `// queue case ${i}`,
      ),
    },
  },
  {
    key: "listing",
    by: "agents-routes",
    branch: "agents/listing-row",
    m: 55,
    checks: "success",
    reviewers: [P],
    issue: "listing",
    title: "GET /user/agents: the listing row, with status and spend",
    body: `The list reads one row per agent from the owner's account, in path order with \`?sort=tree\`: 104 rows read for a page of 100, 0 written.\n\n@${P}, this changes what every agents page reads, so I'd like your eyes on the fields before team-pages builds on them.`,
    files: {
      "apps/api/src/rest/agents-list.ts": lines(88, (i) =>
        i === 0
          ? "// The listing row: one per agent, pushed on change."
          : `  // field ${i}`,
      ),
      "apps/auth/src/account/listing-sql.ts": lines(
        40,
        (i) => `-- listing ${i}`,
      ),
    },
  },
  {
    key: "tree",
    by: "team-pages",
    branch: "agents/tree-path-order",
    m: 25,
    checks: "success",
    reviewers: [P],
    issue: "first",
    title: "/agents/tree: who started whom, in path order",
    body: "The tree reads the listing in path order: one read per page. Each agent shows what it's on, what it merged today and what it spent since.",
    files: {
      "apps/web/src/pages/agents/tree.astro": lines(64, (i) =>
        i === 0
          ? "---\n// The chain, person → lead → heads → workers."
          : `<li data-depth="${i % 4}"></li>`,
      ),
    },
  },
  {
    key: "agentpage",
    by: "agent-page",
    branch: "agents/agent-page",
    m: 15,
    checks: "success",
    issue: "agentpage",
    title: "An agent's page: what it's on, what it merged, its spend",
    body: "The header says what it's doing and why. Below: what's ready for you, what it merged with the evidence, and spend set beside output.",
    files: {
      "apps/web/src/pages/agents/[owner]/[name]/index.astro": lines(90, (i) =>
        i === 0
          ? "---\n// An agent's page."
          : `<section data-part="${i}"></section>`,
      ),
    },
  },
  {
    key: "mainfix",
    by: "main-fix",
    branch: "fix/agents-test",
    m: 30,
    checks: "pending",
    issue: "mainred",
    title: "The /agents system test reads the ready-for-you page",
    body: "Since the ready-for-you page merged, main's system test still looked for the roster's list and failed. It now reads the page's four parts.",
    files: {
      "tests/system/agents.test.ts": lines(26, (i) =>
        i === 0
          ? "// /agents opens on what's ready for you."
          : `// part ${i % 4}`,
      ),
    },
  },
  {
    key: "pool",
    by: "runner-pool",
    branch: "hosted/warm-engines",
    m: 70,
    checks: "pending",
    issue: "hosted",
    title: "Keep a few engines warm, so an agent starts at once",
    body: "A small pool of engines waits with the tools already loaded, and an agent takes one when it starts: two seconds, not twenty. Two agents starting at once can still take the same engine; not ready.",
    files: { "apps/engine/src/pool.ts": lines(44, (i) => `// pool ${i}`) },
  },
  {
    key: "door",
    by: "keys-door",
    branch: "keys/door-swap",
    m: 95,
    checks: "success",
    issue: "keys",
    title: "Swap the saved key into outbound requests at the door",
    body: "The agent sends a placeholder; the door swaps in the saved key for allowed hosts only.",
    files: {
      "apps/keys/src/door.ts": lines(58, (i) => `// door ${i}`),
      "apps/keys/test/fixtures/request.json":
        '{\n  "authorization": "Bearer sk-live-4f2a…"\n}\n',
    },
  },
];

// ---- The seed.

const out: J = { base: BASE, person: PERSON, org: ORG };
const seedStarted = Date.now();
const { token: maraToken, session: maraSession } = await claimFirstAdminSession(
  BASE,
  process.env.ADMIN_CLAIM ?? "",
  PERSON,
);
const mara: Who = { login: PERSON, token: maraToken };
out.token = maraToken;
out.session = maraSession;
await call("PATCH", "/api/v3/user", maraToken, {
  name: "Mara Ruiz",
  bio: "Runs harbor's program of agents.",
});
await call("POST", "/api/v3/admin/organizations", maraToken, {
  login: ORG,
  profile_name: "Harbor",
});
for (const name of ["host", "program", "trials", "books"]) {
  const r = await call("POST", `/api/v3/orgs/${ORG}/repos`, maraToken, {
    name,
    private: true,
    description:
      name === "host"
        ? "The host: Workers, Durable Objects and the web app."
        : name === "program"
          ? "The program's memory: plans, status and notes."
          : name === "trials"
            ? "Scratch: trial runs of fresh agents, each on a branch of its own."
            : "What the program costs.",
  });
  cloneUrls.set(`${ORG}/${name}`, String(r.clone_url));
}
const runner = await call("POST", `/api/v3/orgs/${ORG}/runners`, maraToken, {
  name: "studio",
  capacity: 40,
});
const runnerId = String(runner.id);
const runnerToken = String(runner.token);
out.runner = { id: runnerId, token: runnerToken };
const R = (
  method: string,
  path: string,
  body?: unknown,
  raw?: Uint8Array<ArrayBuffer>,
) => call(method, `/api/runner${path}`, runnerToken, body, raw);
await R("POST", "/report", {
  sessions: [],
  folders: [],
  disk_free: 182_400_000_000,
  budgets: true,
});

// ---- The day, as a timeline: each act at its story time (minutes before now), run oldest first. Before each,
// the seed notes when it really ran beside when it happened in the story (`clock` in seed.json), so
// scripts/seed-team-clock.ts can move what the host recorded onto the story's day.

const who = new Map<string, Who>([[P, mara]]);
const login = (name: string) => (name === P ? P : `${ORG}/${name}`);
const tok = (name: string) => {
  const w = who.get(name);
  if (w === undefined) throw new Error(`${name} wasn't made`);
  return w.token;
};
/**
 * An agent's owner hears a new budget at once, and spend alone at most every five minutes, so a page read right
 * after the seed would say $0.00. So an agent that will spend is made with a quarter more than its budget, and
 * its maker lowers it once the spend is in: that tells both. One whose budget runs out is told by that.
 */
const MADE_WITH = 1.25;
const settles = (m: Member): boolean =>
  m.spend > 0 &&
  !["failed-start", "revoked", "starting", "budget-spent"].includes(m.end);
const settle = (name: string, by: string, budget: number): Promise<J> =>
  call("PUT", `/api/v3/users/${login(name)}/budget`, tok(by), {
    budget_usd: budget,
    was_usd: budget * MADE_WITH,
  });
interface Act {
  m: number;
  what: string;
  run: () => Promise<void>;
}
const acts: Act[] = [];
const at = (m: number, what: string, run: () => Promise<void>) =>
  acts.push({ m, what, run });

// When each member's day ends, where that's a moment of its own (minutes ago).
const END_AT: Record<string, number> = {
  "floor-schema": 380,
  "bounds-audit": 260,
  "runner-box": 150,
  "keys-web": 500,
  "profile-page": 470,
  "keys-door": 60,
  "rev-authority": 900,
  "standing-move": 100,
  "floor-rate": 280,
  architect: 330,
  "product-head": 70,
  "keys-lead": 55,
  "hooks-lead": 600,
};
const idx = new Map(TEAM.map((m, i) => [m.name, i]));
const startAt = (name: string) => 1000 - (idx.get(name) ?? 0) * 12;
const statusAt = (name: string) => {
  const end = END_AT[name];
  return end !== undefined ? end + 5 : 8 + (((idx.get(name) ?? 0) * 7) % 40);
};

// The agents, top down.
TEAM.forEach((m, i) =>
  at(1400 - i * 12, `make ${m.name}`, async () => {
    const grant: J = {
      permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
        checks: "write",
        agents: "write",
      },
      repositories: REPOS,
      ...(m.budget > 0
        ? { budget_usd: m.budget * (settles(m) ? MADE_WITH : 1) }
        : {}),
    };
    const made =
      m.by === P
        ? await call("POST", `/api/v3/orgs/${ORG}/agents`, maraToken, {
            name: m.name,
            display_name: m.display,
            grant,
          })
        : await call("POST", "/api/v3/user/agents", tok(m.by), {
            name: m.name,
            display_name: m.display,
            grant,
          });
    who.set(m.name, {
      login: typeof made.login === "string" ? made.login : login(m.name),
      token: String(made.token),
    });
  }),
);

// The crews are below, once sessions can be started.
const tailNames: string[] = [];

// Sessions: each started by its creator (mara for her own), the runner taking each job as it comes.
const sessions = new Map<string, string>();
const natives = new Map<string, string>();
const native = (name: string) =>
  `${Buffer.from(name).toString("hex").padEnd(32, "0").slice(0, 8)}-0b7f-4a52-9a43-${String(sessions.size).padStart(12, "0")}`;
async function take(expect: string, ack: J): Promise<J | null> {
  for (let i = 0; i < 20; i++) {
    const { job } = (await R("POST", "/jobs/take", { wait: 1 })) as {
      job: J | null;
    };
    if (job === null) return null;
    const mine = String(job.session) === expect;
    await R(
      "POST",
      `/jobs/${String(job.id)}/ack`,
      mine ? ack : { ok: true, kept: [] },
    );
    if (mine) return job;
  }
  return null;
}
async function start(m: Member, answer = true): Promise<void> {
  const goal =
    m.goal !== undefined
      ? { repo: HOST, number: issueNumbers.get(m.goal) }
      : undefined;
  const body = {
    runner: runnerId,
    ...(goal?.number !== undefined ? { goal } : {}),
  };
  let s: J;
  try {
    s = await call(
      "POST",
      `/api/v3/users/${login(m.name)}/sessions`,
      m.by === P ? maraToken : tok(m.by),
      body,
    );
  } catch {
    s = await call(
      "POST",
      `/api/v3/users/${login(m.name)}/sessions`,
      maraToken,
      body,
    );
  }
  const id = String(s.id);
  sessions.set(m.name, id);
  if (!answer) return;
  if (m.end === "failed-start") {
    await take(id, {
      ok: false,
      error: "claude: not logged in on this machine",
    });
    return;
  }
  const nativeId = native(m.name);
  natives.set(m.name, nativeId);
  await take(id, {
    ok: true,
    native_id: nativeId,
    workdir: `/srv/harbor/agents/${m.name}`,
  });
}
const sessionTok = new Map<string, string>();
async function sessionToken(name: string): Promise<string | undefined> {
  const s = sessions.get(name);
  if (s === undefined) return undefined;
  const have = sessionTok.get(name);
  if (have !== undefined) return have;
  const t = String((await R("POST", `/sessions/${s}/token`)).token);
  sessionTok.set(name, t);
  return t;
}
const asAgent = async (name: string) =>
  (await sessionToken(name).catch(() => undefined)) ?? tok(name);

// Issues: sessions are set on them.
const issueNumbers = new Map<string, number>();
Object.entries(ISSUES).forEach(([key, i], k) =>
  at(1060 - k * 5, `issue ${key}`, async () => {
    const r = await call("POST", `/api/v3/repos/${HOST}/issues`, tok(i.by), {
      title: i.title,
      body: i.body,
      ...(key === "spendq" ? { assignees: [P] } : {}),
    });
    issueNumbers.set(key, Number(r.number));
  }),
);

for (const m of TEAM) {
  if (m.end === "revoked" || m.end === "starting") continue;
  at(startAt(m.name), `start ${m.name}`, () => start(m));
}

// The code: main, then each pull request on its own branch.
at(1020, "harbor/host's main", async () => {
  execFileSync(GIT, ["clone", "-q", authed(mara), DIR], {
    env: genv,
    stdio: "ignore",
  });
  git("checkout", "-q", "-B", "main");
  commit(
    mara,
    "Start harbor/host",
    {
      "README.md":
        "# host\n\nharbor's host: Workers and Durable Objects for git and the API, and the web app.\n",
      "package.json":
        JSON.stringify(
          { name: "host", private: true, type: "module" },
          null,
          2,
        ) + "\n",
      "apps/web/src/pages/agents/index.astro":
        "---\n// The agents page: a roster.\n---\n<ul></ul>\n",
    },
    ago(1020),
  );
  push(mara, "main");
});
const prNumbers = new Map<string, number>();
for (const pr of PRS) {
  at(pr.m, `pull ${pr.key}`, async () => {
    const author = { login: login(pr.by), token: tok(pr.by) };
    // As the author: an earlier author may be retired by now, its token ended.
    git("remote", "set-url", "origin", authed(author));
    git("fetch", "-q", "origin");
    git("checkout", "-q", "-B", pr.branch, "origin/main");
    commit(author, pr.title, pr.files, ago(pr.m + 20));
    push(author, pr.branch);
    const issueLine =
      pr.issue !== undefined
        ? `\n\nPart of #${String(issueNumbers.get(pr.issue))}.`
        : "";
    const r = (await call("POST", `/api/v3/repos/${HOST}/pulls`, author.token, {
      title: pr.title,
      head: pr.branch,
      base: "main",
      body: pr.body + issueLine,
    })) as J & { head: { sha: string } };
    prNumbers.set(pr.key, Number(r.number));
    if (pr.checks !== undefined) {
      await call("POST", `/api/v3/repos/${HOST}/check-runs`, author.token, {
        name: "gate",
        head_sha: r.head.sha,
        ...(pr.checks === "pending"
          ? { status: "in_progress" }
          : { status: "completed", conclusion: pr.checks }),
        output:
          pr.checks === "failure"
            ? {
                title: "2 tests failed",
                summary:
                  "queue.test.ts › a second trigger while one is pending writes nothing: expected 0 rows written, got 1\nqueue.test.ts › a claim survives a retry: timed out after 5000 ms",
              }
            : pr.checks === "pending"
              ? { title: "Running", summary: "typecheck, unit, system" }
              : {
                  title: "All green",
                  summary: "typecheck, unit and system tests passed",
                },
      });
      if (pr.checks === "success")
        await call("POST", `/api/v3/repos/${HOST}/check-runs`, author.token, {
          name: "shots",
          head_sha: r.head.sha,
          status: "completed",
          conclusion: "success",
          output: {
            title: "Pages unchanged but the ones this touches",
            summary: "1440 dark and light, 390",
          },
        });
    }
    if (pr.reviewers !== undefined)
      await call(
        "POST",
        `/api/v3/repos/${HOST}/pulls/${String(r.number)}/requested_reviewers`,
        author.token,
        {
          reviewers: pr.reviewers,
        },
      );
  });
  const merger = pr.merge;
  if (merger !== undefined)
    at(pr.m - 25, `merge ${pr.key}`, async () => {
      const n = String(prNumbers.get(pr.key));
      await call(
        "POST",
        `/api/v3/repos/${HOST}/pulls/${n}/reviews`,
        tok(merger),
        {
          event: "APPROVE",
          body: "Read the diff and the measurement; merging.",
        },
      );
      await call("PUT", `/api/v3/repos/${HOST}/pulls/${n}/merge`, tok(merger), {
        merge_method: "squash",
      });
    });
}

// Changes requested again and again: design-chief on agent-page's page, twice, with a push between.
const agentPull = () =>
  `/api/v3/repos/${HOST}/pulls/${String(prNumbers.get("agentpage"))}`;
at(12, "agent-page's first round", async () => {
  await call("POST", `${agentPull()}/reviews`, tok("design-chief"), {
    event: "REQUEST_CHANGES",
    body: "Spend sits under the fold, below the sessions. A person reads spend beside what it bought: put it next to what merged, and say what it spent since its last merge.",
  });
});
at(10, "agent-page's push", async () => {
  const author = { login: login("agent-page"), token: tok("agent-page") };
  git("checkout", "-q", "agents/agent-page");
  commit(
    author,
    "Move spend beside what merged",
    {
      "apps/web/src/components/agents/Spend.astro": lines(30, (i) =>
        i === 0
          ? "---\n// Spend, beside what it bought."
          : `<dd data-row="${i}"></dd>`,
      ),
    },
    ago(10),
  );
  push(author, "agents/agent-page");
});
at(6, "agent-page's second round", async () => {
  await call("POST", `${agentPull()}/reviews`, tok("design-chief"), {
    event: "REQUEST_CHANGES",
    body: "Closer. Two things still: \"since its last merge\" reads $0 for an agent that never merged, which hides the case that matters most; and the controls (stop, fund) sit above what's ready for the reader. What's ready for you comes first.",
  });
});
at(5, "agent-page's question", async () => {
  await call(
    "POST",
    `/api/v3/repos/${HOST}/issues/${String(prNumbers.get("agentpage"))}/comments`,
    tok("agent-page"),
    {
      body: `@${P} one for you before I go on: should funding an agent be on its page at all, or only where you set budgets? design-chief and I read the target differently, and it's your money.`,
    },
  );
});
// keys-door's PR: keys-lead asks for changes (the key in the fixture), before mara stops it.
at(90, "keys-door's review", async () => {
  await call(
    "POST",
    `/api/v3/repos/${HOST}/pulls/${String(prNumbers.get("door"))}/reviews`,
    tok("keys-lead"),
    {
      event: "REQUEST_CHANGES",
      body: "test/fixtures/request.json has a live-looking key in it. Take it out of the branch's history, not just the tip.",
    },
  );
});
at(120, "standing-move's question", async () => {
  await call(
    "POST",
    `/api/v3/repos/${HOST}/issues/${String(issueNumbers.get("standing"))}/comments`,
    tok("standing-move"),
    {
      body: `@${P} before I move anything: does Standing go away entirely, or does it keep the repository's checks? Its checks summary is the one thing nothing else shows today. Until you say, I'm going ahead with the redirect and moving the checks summary onto the repository page.`,
    },
  );
});
at(45, "pack-upkeep's note", async () => {
  await call(
    "POST",
    `/api/v3/repos/${HOST}/issues/${String(issueNumbers.get("packs"))}/comments`,
    tok("pack-upkeep"),
    {
      body: "Third attempt at the incremental step: the reclaim still walks every root when two pushes land within a minute. Retrying with the cursor kept per root rather than per repository.",
    },
  );
});

// Statuses, in each agent's session where it has one.
for (const m of TEAM) {
  const said = m.status;
  if (said === undefined) continue;
  at(statusAt(m.name), `status ${m.name}`, async () => {
    const issue =
      said.issue !== undefined
        ? `${HOST}#${String(issueNumbers.get(said.issue))}`
        : undefined;
    // A status is one text in the agent's own words, what its work rests on said in the sentence, and the issue in it.
    const on = issue !== undefined ? ` (${issue})` : "";
    await call("POST", "/api/v3/user/statuses", await asAgent(m.name), {
      text: `${said.text}${on}`,
    });
  });
}
// Goals (an agent's own, apart from what a session is on), for /agents' line under the words
// (githost/githost#282): who set each, and where it stands. agents-routes says mara's is done, and
// she hasn't answered; main-fix says platform-head's is, which mara may answer for; design-chief
// said "Not yet" to team-pages. Minutes ago: set, then claimed, then called.
(
  [
    [
      "lead",
      P,
      600,
      "harbor/host serves its first customers, and stays up while it does",
    ],
    [
      "design-chief",
      "lead",
      560,
      "Every page a person opens first reads well on a phone and on a big screen",
    ],
    [
      "agents-routes",
      P,
      400,
      "The agents listing answers in one read, however many agents there are",
      25,
    ],
    [
      "main-fix",
      "platform-head",
      200,
      "harbor/host's main passes its checks again, and the test that broke it reads the page as it is",
      8,
    ],
    [
      "team-pages",
      "design-chief",
      380,
      "/agents reads whole at 390 and 1440, with a real team in it",
      90,
      "The tree still cuts names at 390. Fix that, then say it's done again.",
    ],
  ] as const
).forEach(
  ([m, by, setAt, sentence, claimAt, notYet]: readonly [
    string,
    string,
    number,
    string,
    number?,
    string?,
  ]) => {
    at(setAt, `goal ${m}`, async () => {
      await call(
        "PUT",
        `/api/v3/users/${login(m)}/goal`,
        by === P ? maraToken : await asAgent(by),
        { sentence },
      );
    });
    if (claimAt === undefined) return;
    at(claimAt, `goal claim ${m}`, async () => {
      await call(
        "POST",
        `/api/v3/users/${login(m)}/goal/claim`,
        await asAgent(m),
        {},
      );
    });
    if (notYet === undefined) return;
    at(claimAt - 30, `goal call ${m}`, async () => {
      await call(
        "POST",
        `/api/v3/users/${login(m)}/goal/calls`,
        await asAgent(by),
        { verdict: "not_yet", reason: notYet },
      );
    });
  },
);
// design-chief's statuses over its day, so its words have a history.
(
  [
    [
      420,
      "The first shot is a roster of names and states: it doesn't say what the agents got done. Starting over from what a person looks for.",
    ],
    [
      330,
      "Drew the target: ready for you, going wrong, merged, then the team down the side.",
    ],
    [
      250,
      "Started team-pages, agent-page and standing-move; team-seed brings up a team to judge them against.",
    ],
    [
      100,
      "team-pages' first piece beats what's there: merged. agent-page's spend still sits under the fold.",
    ],
    [
      11,
      "Asked agent-page for a second round: what's ready for you before the controls, and $0 since merging shown as never merged.",
    ],
  ] as const
).forEach(([m, text]) =>
  at(m, "design-chief's history", async () => {
    await call("POST", "/api/v3/user/statuses", await asAgent("design-chief"), {
      text: `${text} (${HOST}#${String(issueNumbers.get("first"))})`,
    });
  }),
);
// mara's notes to her agents; lead takes its deliveries (heard), design-chief and pack-upkeep haven't yet.
(
  [
    [
      50,
      "lead",
      "If the listing row slips, move someone from the workflows work onto it and tell me which issue you paused.",
    ],
    [
      40,
      "pack-upkeep",
      "You've spent a lot since your last push. Before you retry the build again, write down what you've learned.",
    ],
    [
      30,
      "design-chief",
      "The tree reads well at four levels. Try it with a hundred agents before you settle the spacing.",
    ],
  ] as const
).forEach(([m, to, text]) =>
  at(m, `mara's note to ${to}`, async () => {
    await call("POST", `/api/v3/users/${login(to)}/messages`, maraToken, {
      text,
    });
  }),
);
// lead writes to mara: what's ready for her.
at(20, "lead's note to mara", async () => {
  await call("POST", `/api/v3/users/${P}/messages`, await asAgent("lead"), {
    text: "Three changes are ready for your review today: agents-routes' listing row, team-pages' tree, and floor-queue's fix once its tests pass. I'd read the listing row first; the pages build on it.",
  });
});
// lead's session has run all day, and its transcript is as long as that makes it. Its runner sends it in pieces.
const transcriptRounds = Number(process.env.SEED_TRANSCRIPT ?? 200);
if (transcriptRounds > 0)
  at(2, "lead's transcript", async () => {
    const s = sessions.get("lead");
    if (s === undefined) return;
    const bytes = new TextEncoder().encode(
      longTranscript({
        login: login("lead"),
        native: natives.get("lead") ?? "",
        cwd: "/srv/harbor/agents/lead",
        by: P,
        brief:
          "Run the program that builds harbor/host. Start with the agents pages, and tell me when there's something to look at.",
        from: T0 - startAt("lead") * M,
        to: T0 - 2 * M,
        rounds: transcriptRounds,
      }).join(""),
    );
    const PIECE = 1 << 20;
    for (let at = 0; at < bytes.length; at += PIECE)
      await R(
        "PUT",
        `/sessions/${s}/transcript?offset=${String(at)}`,
        undefined,
        bytes.slice(at, at + PIECE),
      );
  });
// lead hears everything written to it: it takes each delivery and acknowledges it, as githost's plugin does, and
// once more at the day's end (lines written in the last two seconds aren't offered yet).
for (const m of [25, 1])
  at(m, "lead hears its deliveries", async () => {
    await new Promise((done) => setTimeout(done, 3_000));
    const t = await asAgent("lead");
    for (let i = 0; i < 20; i++) {
      const { delivery } = (await call(
        "GET",
        "/api/v3/notifications?wait=0",
        t,
      )) as { delivery?: { id: string } | null };
      if (delivery === undefined || delivery === null) return;
      await call(
        "POST",
        `/api/v3/notifications/deliveries/${encodeURIComponent(delivery.id)}/ack`,
        t,
      );
    }
  });
// routes-tests takes once and no more: an Inbox that was listened to and then isn't is what makes a running session
// read unheard, once a delivery has waited a minute untaken (apps/repo/src/inbox/wake/wake-ops.ts).
at(4, "routes-tests takes its deliveries", async () => {
  await call(
    "GET",
    "/api/v3/notifications?wait=0",
    await asAgent("routes-tests"),
  );
});

// Spend: each session reports its turns, spread over its hours; reported just before its day ends, or
// just after its newest status.
/** What a turn that cost `usd` used, at Opus 5.5's list prices: half of it read from the cache. */
const tokensFor = (usd: number) => ({
  input_tokens: Math.round((usd * 0.05) / 4e-6),
  cache_creation_input_tokens: Math.round((usd * 0.2) / 5e-6),
  output_tokens: Math.round((usd * 0.25) / 20e-6),
  cache_read_input_tokens: Math.round((usd * 0.5) / 0.2e-6),
});
for (const m of TEAM) {
  if (
    m.spend <= 0 ||
    m.end === "failed-start" ||
    m.end === "revoked" ||
    m.end === "starting"
  )
    continue;
  const end = END_AT[m.name];
  const reportAt = end !== undefined ? end + 2 : statusAt(m.name) - 1;
  const from = startAt(m.name);
  at(reportAt, `spend ${m.name}`, async () => {
    const t = await sessionToken(m.name);
    if (t === undefined) return;
    const n = Math.min(20, Math.max(3, Math.round(m.spend / 8)));
    const turns = Array.from({ length: n }, (_, i) => ({
      turn: `${m.name}-${String(i).padStart(3, "0")}`,
      state:
        i === n - 1 && m.end !== "running" && m.end !== "unheard"
          ? "idle"
          : "working",
      at: ago(Math.round(reportAt + ((from - reportAt) * (n - 1 - i)) / n)),
      usage: [
        {
          model: "claude-opus-5-5",
          requests: 4 + (i % 5),
          ...tokensFor(m.spend / n),
        },
      ],
    }));
    await call(
      "POST",
      `/api/v3/users/${login(m.name)}/sessions/${String(sessions.get(m.name))}/usage`,
      t,
      { turns },
    );
    if (settles(m)) await settle(m.name, m.by, m.budget);
  });
}

// Where each ends up.
for (const m of TEAM) {
  const when =
    END_AT[m.name] ??
    (m.end === "unheard" ? 3 : m.end === "starting" ? 2 : undefined);
  if (when === undefined) continue;
  at(when, `end ${m.name} (${m.end})`, async () => {
    const s = sessions.get(m.name);
    const by = m.by === P ? maraToken : tok(m.by);
    switch (m.end) {
      case "asleep":
        if (s !== undefined)
          await R("POST", `/sessions/${s}/state`, { state: "asleep" });
        return;
      case "ended":
        if (s === undefined) return;
        await call(
          "POST",
          `/api/v3/users/${login(m.name)}/sessions/${s}/cancel`,
          by,
        );
        await take(s, { ok: true, kept: [] });
        return;
      case "retired":
        await call("POST", `/api/v3/users/${login(m.name)}/retire`, by);
        if (s !== undefined) await take(s, { ok: true, kept: [] });
        return;
      case "suspended":
        await call(
          "PUT",
          `/api/v3/users/${login(m.name)}/suspended`,
          maraToken,
          {
            reason:
              "It committed a live-looking key to a test fixture. Stopped until I've looked at the branch.",
          },
        );
        if (s !== undefined) await take(s, { ok: true, kept: [] });
        return;
      case "revoked":
        await call("POST", `/api/v3/agents/${login(m.name)}/revoke`, maraToken);
        return;
      case "unheard":
        await call(
          "POST",
          `/api/v3/users/${login(m.name)}/messages`,
          tok(m.by),
          {
            text: "Hold the ceiling at 110 rows a page; tell me if the tree's read needs more.",
          },
        );
        return;
      case "starting":
        // Nobody takes its job, so it reads starting (demo-team keeps the runner reporting).
        await start(m, false);
        return;
      default:
        return;
    }
  });
}

// ---- The crews: the agents a program has made over its life, so /agents is judged at size. Each crew has a lead
// that makes the rest. Most of them did one thing and finished; some were retired after; some never started; a few
// were made in the last hour. SEED_TAIL scales the crews' sizes (about 170 agents; 0 for none).
interface Crew {
  lead: string;
  by: string;
  size: number;
  kind: string;
}
const CREWS: readonly Crew[] = [
  { lead: "parity-lead", by: "lead", size: 6, kind: "parity-read" },
  { lead: "parity-api", by: "parity-lead", size: 22, kind: "parity-row" },
  { lead: "parity-git", by: "parity-lead", size: 16, kind: "git-row" },
  { lead: "row-suite", by: "parity-api", size: 10, kind: "suite" },
  { lead: "docs-lead", by: "lead", size: 18, kind: "docs-pass" },
  { lead: "trials-lead", by: "lead", size: 24, kind: "trial-runner" },
  { lead: "review-lead", by: "platform-head", size: 18, kind: "rev" },
  { lead: "bench-lead", by: "row-meter", size: 14, kind: "bench" },
  { lead: "shots-lead", by: "design-chief", size: 18, kind: "shots" },
  { lead: "box-lead", by: "runner-cloud", size: 14, kind: "box-trial" },
];
const tailSize = Number(process.env.SEED_TAIL ?? 170);

/** What a crew's agents say: every length, with no link, one or several, here and in other repositories. */
const CREW_SAID: readonly string[] = [
  "Done.",
  "Finished the trial: twelve fresh agents each merged a fix for their issue, two needed a second try.",
  "The row passes on the system now (harbor/host#{issue:floor}); nothing open on my side.",
  "Reading the docs as a stranger would.",
  "Shot every page it touches at 390 and 1440; what differs is in harbor/host#{pull:tree}.",
  "Measured harbor/host#{pull:meter} before and after: the read is one call a page, where it was one per agent. That holds while a page stays at 100 agents; past that it's two.",
  "Filed what I found as harbor/program#1 and harbor/program#2, and fixed the third myself in harbor/host#{pull:rate}.",
  "Moved the suite onto the system. Every check passes or is retired with its reason.",
  "Compared three ways to keep a long list in order: by when it changed, by name, and by who made whom. Changed-first is what a person looks for when they come back after a day, name is what they look for when they know who they want, and the tree answers who to ask about it. I went with changed-first and kept the tree on a page of its own, on the bet that most visits are the first kind. If people mostly arrive looking for one agent, name should come first, and it's a one-line change. The numbers behind this are in harbor/host#{issue:listing}, with the two lists I tried side by side in harbor/trials#3 and harbor/trials#4.",
  "Merged, measured, and the branch is gone.",
  "harbor/books#1 has the prices I checked the estimate against; the estimate holds.",
  "Retrying: the box ran out of memory linking the engine, so I moved to the next size up (harbor/host#{issue:hosted}).",
  "Reviewed the port against the old pages in both browsers. Two things differ: the date on a closed issue, which now says when it closed and not when it opened, and a long title, which wraps where it used to be cut. I think both are better, and I've left them.",
  "Asked parity-lead whether an archived repository still lists its rules. Going ahead as if it does, since GitHub's does.",
  "Nothing to fix: the row already held.",
  "Two of the five fail on a cold start and pass on a second try; I'm finding out why before I call them done.",
  "Renamed it everywhere, the docs too (harbor/host#{issue:agentpage}).",
  "Checked 41 rows by hand against GitHub's: 38 match, and the other three are in harbor/program#2 with what each does differently.",
  "Trying the smaller box.",
  "The migration runs both ways on a copy of the data, in 40 seconds. I'm assuming nobody writes while it runs, which holds if it goes out at night.",
  "@harbor/lead the last of the old pages is gone; harbor/host#{pull:profile} took it out.",
  "Half done: the list reads right and the detail page doesn't yet.",
  "Read harbor/host#{pull:design} twice and wrote down the four places where it says one thing and the code does another. None of them matters to a person using it. I'd fix the words and leave the code.",
  "Pictures of every page at four widths, before and after.",
  "Closed as a duplicate of harbor/host#{issue:rows}.",
  "Wrote the case for harbor/host#{pull:queue}, harbor/host#{issue:floor}, harbor/trials#1 and harbor/program#1 in one test, since they're the same bug seen four ways: a second trigger arrives while the first is pending.",
];
let saidN = 0;
/** The next of CREW_SAID whose pull requests and issues are there by now. */
const crewWords = (): string => {
  const REF = /\{(issue|pull):([^}]+)\}/g;
  const numberOf = (kind: string, key: string) =>
    (kind === "pull" ? prNumbers : issueNumbers).get(key);
  for (let i = 0; i < CREW_SAID.length; i++) {
    const said = CREW_SAID[saidN++ % CREW_SAID.length] ?? "Done.";
    if (
      [...said.matchAll(REF)].every(
        ([, kind = "", key = ""]) => numberOf(kind, key) !== undefined,
      )
    )
      return said.replace(REF, (_, kind: string, key: string) =>
        String(numberOf(kind, key)),
      );
  }
  return "Done.";
};
const crewSays = async (name: string): Promise<void> => {
  await call("POST", "/api/v3/user/statuses", await asAgent(name), {
    text: crewWords(),
  });
};
const makeCrewmate = async (
  name: string,
  by: string,
  budget: number,
  leads: boolean,
): Promise<void> => {
  const made = await call("POST", "/api/v3/user/agents", tok(by), {
    name,
    grant: {
      permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
        ...(leads ? { agents: "write" } : {}),
      },
      repositories: REPOS,
      budget_usd: budget,
    },
  });
  who.set(name, {
    login: typeof made.login === "string" ? made.login : login(name),
    token: String(made.token),
  });
};
/** Its one piece of work: started, something said, its spend reported, and its session over. */
const mate = (name: string, by: string, end: Member["end"]): Member => ({
  name,
  by,
  budget: 2,
  display: name,
  spend: 0,
  end,
});
const crewSpend = async (name: string, usd: number, m: number) => {
  const t = await sessionToken(name);
  if (t === undefined) return;
  await call(
    "POST",
    `/api/v3/users/${login(name)}/sessions/${String(sessions.get(name))}/usage`,
    t,
    {
      turns: [
        {
          turn: `${name}-000`,
          state: "working",
          at: ago(m),
          usage: [{ model: "claude-opus-5-5", requests: 6, ...tokensFor(usd) }],
        },
      ],
    },
  );
};
const crewLive: Member[] = [];
if (tailSize > 0) {
  const scale = tailSize / 170;
  const size = (c: Crew): number => Math.round(c.size * scale);
  // A lead's budget covers its crew's, the crews its crew leads make, and its own work.
  const budgetOf = (c: Crew): number =>
    size(c) * 2 * MADE_WITH +
    6 +
    CREWS.filter((x) => x.by === c.lead).reduce((n, x) => n + budgetOf(x), 0);
  CREWS.forEach((c, i) => {
    at(1178 - i, `make ${c.lead}`, () =>
      makeCrewmate(c.lead, c.by, budgetOf(c), true),
    );
    at(700 - i * 45, `status ${c.lead}`, () => crewSays(c.lead));
  });
  let n = 0;
  for (const c of CREWS)
    for (let k = 1; k <= size(c); k++, n++) {
      const name = `${c.kind}-${String(k)}`;
      // The trials' pull requests are by trial-runners, so those are all made before the first.
      const m =
        c.kind === "trial-runner" ? 1160 - k * 2 : 1150 - ((n * 47) % 1000);
      at(m, `make ${name}`, () =>
        makeCrewmate(name, c.lead, n % 8 === 5 ? 2 : 2 * MADE_WITH, false),
      );
      if (c.kind === "trial-runner") tailNames.push(name);
      // One in eight never started, and half of those have said nothing.
      if (n % 8 === 5) {
        if (n % 16 === 5) at(m - 6, `status ${name}`, () => crewSays(name));
        continue;
      }
      const member = mate(name, c.lead, "ended");
      const s = () => String(sessions.get(name));
      at(m - 2, `start ${name}`, () => start(member));
      if (n % 5 === 0) at(m - 8, `first status ${name}`, () => crewSays(name));
      at(m - 20, `status ${name}`, async () => {
        await crewSays(name);
        await crewSpend(name, 0.2 + (n % 9) * 0.19, m - 20);
        await settle(name, c.lead, 2);
      });
      at(m - 24, `end ${name}`, async () => {
        // One in six was retired when it finished.
        if (n % 6 === 1 && c.kind !== "trial-runner")
          await call(
            "POST",
            `/api/v3/users/${login(name)}/retire`,
            tok(c.lead),
          );
        else
          await call(
            "POST",
            `/api/v3/users/${login(name)}/sessions/${s()}/cancel`,
            tok(c.lead),
          );
        await take(s(), { ok: true, kept: [] });
      });
    }
  // Made in the last hour, and at work; the newest hasn't said anything yet.
  (
    [
      [52, "parity-fresh", "parity-lead"],
      [41, "docs-fresh", "docs-lead"],
      [28, "rev-fresh", "review-lead"],
      [14, "shots-fresh", "shots-lead"],
      [6, "suite-fresh", "row-suite"],
    ] as const
  ).forEach(([m, name, by]) => {
    const member = mate(name, by, "running");
    crewLive.push(member);
    at(m, `make ${name}`, () => makeCrewmate(name, by, 2, false));
    at(m - 1, `start ${name}`, () => start(member));
    if (name !== "suite-fresh")
      at(m - 5, `status ${name}`, () => crewSays(name));
  });
}

// The other repositories the statuses name. harbor/books is outside every agent's grant, so a status that names its
// issue names something most readers can't see.
at(1100, "issues in harbor/program and harbor/books", async () => {
  for (const title of [
    "The plan names a page that isn't written",
    "Two notebooks say different things about the row ceiling",
  ])
    await call("POST", `/api/v3/repos/${PROGRAM}/issues`, tok("lead"), {
      title,
      body: "Found while reading the notes as a newcomer.",
    });
  await call("POST", `/api/v3/repos/${BOOKS}/issues`, maraToken, {
    title: "What each size of box costs",
    body: "Kept apart from the program: the agents don't need it.",
  });
});

// ---- The bad day.

/** A completed check run on a commit, by whoever ran it. */
const checkRun = (
  repo: string,
  sha: string,
  token: string,
  name: string,
  conclusion: "success" | "failure",
  title: string,
  summary: string,
) =>
  call("POST", `/api/v3/repos/${repo}/check-runs`, token, {
    name,
    head_sha: sha,
    status: "completed",
    conclusion,
    output: { title, summary },
  });

// harbor/host's main fails after the ready-for-you page merges (115 minutes ago); main-fix takes it on.
at(100, "harbor/host's main fails", async () => {
  git("fetch", "-q", "origin");
  const sha = git("rev-parse", "origin/main");
  await checkRun(
    HOST,
    sha,
    tok("design-chief"),
    "gate",
    "failure",
    "1 test failed",
    "system › agents.test.ts › /agents lists the team: expected the roster's list, found none",
  );
});
at(80, "main-fix's issue", async () => {
  const r = await call(
    "POST",
    `/api/v3/repos/${HOST}/issues`,
    tok("main-fix"),
    {
      title: "main fails its system tests",
      body: "Since the ready-for-you page merged, `gate` fails on main: the /agents system test still looks for the roster's list. I'm updating the test to read the page's four parts.",
    },
  );
  issueNumbers.set("mainred", Number(r.number));
});

// harbor/program's main fails too, and nobody says they're on it.
const PROGRAM_DIR = join(WORK, "program");
at(700, "harbor/program's main", async () => {
  execFileSync(GIT, ["clone", "-q", authed(mara, PROGRAM), PROGRAM_DIR], {
    env: genv,
    stdio: "ignore",
  });
  gitAt(PROGRAM_DIR, "checkout", "-q", "-B", "main");
  commit(
    mara,
    "Start the program's notes",
    {
      "README.md": "# program\n\nharbor's program: plans, status and notes.\n",
      "STATUS.md": "# Status\n\nThe agents pages come first.\n",
    },
    ago(700),
    PROGRAM_DIR,
  );
  push(mara, "main", PROGRAM, PROGRAM_DIR);
});
at(65, "harbor/program's main fails", async () => {
  const author = { login: login("lead"), token: tok("lead") };
  commit(
    author,
    "Status: the agents pages, and who's on each",
    {
      "STATUS.md":
        "# Status\n\nThe agents pages come first: see [the plan](plans/agents.md).\n",
    },
    ago(65),
    PROGRAM_DIR,
  );
  push(author, "main", PROGRAM, PROGRAM_DIR);
  await checkRun(
    PROGRAM,
    gitAt(PROGRAM_DIR, "rev-parse", "HEAD"),
    tok("lead"),
    "links",
    "failure",
    "1 broken link",
    "STATUS.md:3: plans/agents.md doesn't exist",
  );
});

// A hundred scratch pull requests in harbor/trials, by the tail's agents: trial runs nobody needs to read.
const TRIALS_DIR = join(WORK, "trials");
const trialCount = Number(process.env.SEED_TRIALS ?? 100);
const TRIAL_ON: readonly string[] = [
  "add a health route",
  "rename a field across the API",
  "fix a flaky test",
  "write a migration",
  "split a long module",
  "answer an issue from the docs",
  "bump a dependency",
  "add a page's empty state",
];
if (trialCount > 0)
  at(990, "harbor/trials' main", async () => {
    execFileSync(GIT, ["clone", "-q", authed(mara, TRIALS), TRIALS_DIR], {
      env: genv,
      stdio: "ignore",
    });
    gitAt(TRIALS_DIR, "checkout", "-q", "-B", "main");
    commit(
      mara,
      "Start harbor/trials",
      {
        "README.md":
          "# trials\n\nScratch: each trial on a branch of its own.\n",
      },
      ago(990),
      TRIALS_DIR,
    );
    push(mara, "main", TRIALS, TRIALS_DIR);
  });
for (let n = 0; n < trialCount; n++) {
  const m = 960 - n * 9;
  at(m, `trial ${String(n + 1)}`, async () => {
    const name = tailNames[n % Math.max(1, tailNames.length)] ?? "lead";
    const author = { login: login(name), token: tok(name) };
    const on = TRIAL_ON[n % TRIAL_ON.length] ?? "a trial";
    const branch = `trial/${String(n + 1).padStart(3, "0")}`;
    gitAt(TRIALS_DIR, "checkout", "-q", "-B", branch, "main");
    commit(
      author,
      `Trial ${String(n + 1)}: ${on}`,
      {
        [`trials/${String(n + 1).padStart(3, "0")}.md`]: `# Trial ${String(n + 1)}\n\n${on}.\n`,
      },
      ago(m + 5),
      TRIALS_DIR,
    );
    push(author, branch, TRIALS, TRIALS_DIR);
    const r = (await call(
      "POST",
      `/api/v3/repos/${TRIALS}/pulls`,
      author.token,
      {
        title: `Trial ${String(n + 1)}: ${on}`,
        head: branch,
        base: "main",
        body: `A fresh agent's trial run: ${on}. Scratch; nothing here is meant to merge.`,
      },
    )) as J & { head: { sha: string } };
    // lead runs the checks: an idle agent's grant has none.
    if (n % 5 === 4)
      await checkRun(
        TRIALS,
        r.head.sha,
        tok("lead"),
        "gate",
        "failure",
        "Typecheck failed",
        "trials: 1 error",
      );
  });
}

// Run the day, oldest first (stable: acts at the same minute keep the order they were written in).
const clock: [number, number][] = [];
for (const a of acts.sort((x, y) => y.m - x.m)) {
  clock.push([Date.now(), a.m]);
  await step(a.what, a.run);
}
clock.push([Date.now(), 0]);
out.clock = { started: seedStarted, points: clock };
// Each agent's own token, its first: what it signs in with (scripts/demo-signin.ts, scripts/look.ts).
out.agents = Object.fromEntries(
  [...who.values()].filter((w) => w.login !== P).map((w) => [w.login, w.token]),
);
out.issues = Object.fromEntries(issueNumbers);
out.pulls = Object.fromEntries(prNumbers);
out.sessions = Object.fromEntries(sessions);

// The runner's report: what it holds now.
const live = [...TEAM, ...crewLive]
  .filter(
    (m) =>
      sessions.has(m.name) &&
      ["running", "unheard", "asleep", "budget-spent"].includes(m.end),
  )
  .map((m) => ({
    session: String(sessions.get(m.name)),
    agent: login(m.name),
    state: m.end === "asleep" ? "asleep" : "running",
  }));
out.live = live;
await step("the runner's report", async () => {
  await R("POST", "/report", {
    sessions: live,
    folders: live.map((l) => ({
      agent: l.agent,
      bytes: 40_000_000 + l.agent.length * 9_000_000,
    })),
    disk_free: 182_400_000_000,
    budgets: true,
  });
});

writeFileSync(join(WORK, "seed.json"), JSON.stringify(out, null, 2));
console.log(
  `seed-team: ${String(who.size - 1)} agents, ${String(prNumbers.size)} pull requests and ${String(trialCount)} trials, ${String(issueNumbers.size)} issues; ${String(failures)} steps failed`,
);
if (failures > 0) process.exitCode = 1;
