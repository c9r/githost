// `node scripts/seed-tonight.ts <workdir>`: after `pnpm demo:system <workdir>` has seeded its story, add
// a program shaped like githost/program's own on the night of 2026-12-16, for walking "where the work
// stands" as a person who comes back (program projects/product/notebooks/page.md):
//
//   relay, a repository in geo, whose board has 12 open cards and only one in order: "Move the tiles
//   to the new store", ranked 9 days ago, that nobody is on now. The rest are filed with no rank.
//   ines's agents there, each in its own words, and each session in a different state:
//     router: at work, on the ranked card.
//     indexer: said what it's on, then ines stopped it.
//     tiler: its last turn failed for good ("API Error: 529 overloaded").
//     docs-bot: asleep on ines's Claude limit, until 2 hours from now.
//     pricer: said what it's on, was stopped, and has been started again without saying anything since.
//     mapper: no session githost started: a status on its own token, naming no card.
//   Most are assuming something; one guess is put right (see CORRECT below).
//
// Reads BASE and ines's token and session from <workdir>/seed.json (seed-system's). The system has no
// dev clock, so what the host records reads "just now"; commit dates carry the 9 days.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const work = process.argv[2];
if (work === undefined)
  throw new Error("usage: node scripts/seed-tonight.ts <workdir>");
/** What seed-system leaves for later steps (scripts/seed-system.ts, its end). */
interface Seed {
  readonly base?: string | undefined;
  readonly human: string;
  readonly token: string;
}
const seed = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as Seed;
// seed-system no longer writes its base; the demo serves on PORT (8787 by default).
const BASE =
  process.env.BASE ??
  seed.base ??
  `http://localhost:${process.env.PORT ?? "8787"}`;
const ines = seed.token;
const ORG = "geo";
/** TONIGHT_TAG: a second copy beside the first, in the same demo (names end in -<tag>). */
const TAG = process.env.TONIGHT_TAG ?? "";
const tagged = (name: string): string => (TAG === "" ? name : `${name}-${TAG}`);
const REPO = tagged("relay");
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
    if (r.status === 429 && tries < 3) {
      const wait = Math.min(Number(r.headers.get("retry-after") ?? "10"), 120);
      await new Promise((done) => setTimeout(done, wait * 1000));
      continue;
    }
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t}`);
    return (t !== "" ? JSON.parse(t) : {}) as J;
  }
}

// The board: one card in order, from 9 days ago, and 11 filed since with none.
interface Card {
  readonly path: string;
  readonly title: string;
  readonly state: "todo" | "doing";
  readonly rank?: number | undefined;
  readonly assignees?: readonly string[] | undefined;
}
const CARDS: readonly Card[] = [
  {
    path: "issues/tile-store.md",
    title: "Move the tiles to the new store",
    state: "doing",
    rank: 1,
    assignees: ["router"],
  },
  {
    path: "issues/index-rebuild.md",
    title: "Rebuild the search index nightly",
    state: "doing",
  },
  {
    path: "issues/tile-seams.md",
    title: "Seams between tiles at zoom 14",
    state: "doing",
  },
  {
    path: "issues/api-docs.md",
    title: "Document the batch lookup",
    state: "doing",
  },
  {
    path: "issues/pricing.md",
    title: "Price lookups by region",
    state: "doing",
  },
  {
    path: "issues/retry-budget.md",
    title: "Retry budget for the geocoder",
    state: "todo",
  },
  { path: "issues/style-dark.md", title: "A dark map style", state: "todo" },
  {
    path: "issues/postcodes.md",
    title: "Postcodes for the new districts",
    state: "todo",
  },
  {
    path: "issues/latency.md",
    title: "Latency over 400 ms in eu-west",
    state: "todo",
  },
  {
    path: "issues/attribution.md",
    title: "Attribution on every tile",
    state: "todo",
  },
  {
    path: "issues/quota-mail.md",
    title: "Mail when a key nears its quota",
    state: "todo",
  },
  {
    path: "issues/cache-warm.md",
    title: "Warm the cache after a deploy",
    state: "todo",
  },
];
const fileOf = (c: Card): string =>
  [
    "---",
    `state: ${c.state}`,
    ...(c.rank === undefined ? [] : [`rank: ${String(c.rank)}`]),
    ...(c.assignees === undefined
      ? []
      : [`assignees: [${c.assignees.map(tagged).join(", ")}]`]),
    "---",
    `# ${c.title}`,
    "",
  ].join("\n");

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

const agents = [
  "router",
  "indexer",
  "tiler",
  "docs-bot",
  "pricer",
  "mapper",
] as const;
type Name = (typeof agents)[number];
const tokens = new Map<Name, string>();
for (const name of agents) {
  const made = await api("POST", "/api/v3/user/agents", { name: tagged(name) });
  tokens.set(name, String(made.token));
}
const login = (n: Name): string => `${seed.human}/${tagged(n)}`;
const tokenOf = (n: Name): string => {
  const t = tokens.get(n);
  if (t === undefined) throw new Error(`no token for ${n}`);
  return t;
};

const made = await api("POST", `/api/v3/orgs/${ORG}/repos`, {
  name: REPO,
  private: true,
});
for (const n of agents)
  await api(
    "PUT",
    `/api/v3/repos/${ORG}/${REPO}/collaborators/${encodeURIComponent(login(n))}`,
    { permission: "push" },
  );
const dir = mkdtempSync(join(tmpdir(), "seed-tonight-"));
const remote = String(made.clone_url).replace(
  "://",
  `://${encodeURIComponent(seed.human)}:${encodeURIComponent(ines)}@`,
);
execFileSync("git", ["init", "-q", "-b", "main", dir]);
write(dir, {
  "README.md": "# relay\n\nThe geocoder's tiles, index and pricing.\n",
});
const [first, ...rest] = CARDS;
if (first === undefined) throw new Error("no cards");
write(dir, { [first.path]: fileOf(first) });
const nineDays = new Date(NOW - 9 * DAY).toISOString();
git(dir, nineDays, "add", "-A");
git(dir, nineDays, "commit", "-qm", "Put the tile store first");
rest.forEach((c, i) => {
  write(dir, { [c.path]: fileOf(c) });
  const at = new Date(NOW - (8 - i * 0.6) * DAY).toISOString();
  git(dir, at, "add", "-A");
  git(dir, at, "commit", "-qm", `File "${c.title}"`);
});
execFileSync("git", ["-C", dir, "push", "-q", remote, "HEAD:refs/heads/main"], {
  stdio: ["ignore", "ignore", "inherit"],
});

// A runner of ines's own, so each session is one githost started and the statuses carry it.
const runner = await api("POST", "/api/v3/user/runners", {
  name: "night box",
  capacity: 8,
});
const runnerId = String(runner.id);
const runnerToken = String(runner.token);
const R = (method: string, path: string, body?: unknown) =>
  api(method, `/api/runner${path}`, body, runnerToken);
const answer = async (body: J): Promise<void> => {
  const { job } = (await R("POST", "/jobs/take", { wait: 0 })) as {
    job: J | null;
  };
  if (job === null) throw new Error("no job to take");
  await R("POST", `/jobs/${String(job.id)}/ack`, { ok: true, ...body });
};
let native = 0;
const start = async (n: Name, card: Card): Promise<string> => {
  const s = await api("POST", `/api/v3/users/${login(n)}/sessions`, {
    runner: runnerId,
    goal: { repo: `${ORG}/${REPO}`, path: card.path },
  });
  native++;
  await answer({
    native_id: `00000000-0000-4000-8000-${String(native).padStart(12, "0")}`,
    workdir: `/srv/githostd/agents/${n}`,
  });
  // Its first turn, as githostd reports it: the session's "started" moment comes from this.
  await R("POST", `/sessions/${String(s.id)}/state`, { state: "running" });
  return String(s.id);
};
const sessionToken = async (session: string): Promise<string> =>
  String((await R("POST", `/sessions/${session}/token`)).token);
const says = (
  token: string,
  text: string,
  card: Card | null,
  // What it hasn't checked, said in the same prose after its words.
  unchecked: readonly string[] = [],
) =>
  api(
    "POST",
    "/api/v3/user/statuses",
    {
      // A status is just text: the issue file it names is what it's indexed by.
      text: [
        text,
        ...(card === null ? [] : [`(${ORG}/${REPO}:${card.path})`]),
        ...unchecked,
      ].join(" "),
    },
    token,
  );
const card = (path: string): Card => {
  const c = CARDS.find((x) => x.path === path);
  if (c === undefined) throw new Error(path);
  return c;
};
const stop = async (n: Name, session: string): Promise<void> => {
  await api("POST", `/api/v3/users/${login(n)}/sessions/${session}/cancel`);
  await answer({ kept: [] });
};

// router: at work, on the one card in order. Its guess is put right below (CORRECT).
const routerCard = card("issues/tile-store.md");
const routerSession = await start("router", routerCard);
const routerToken = await sessionToken(routerSession);
await says(
  routerToken,
  "Copying the zoom 10–12 tiles to the new store; 40% done.",
  routerCard,
  [
    "The old store stays readable until the copy is checked. I haven't asked ops.",
  ],
);
// indexer: said what it's on, then stopped.
{
  const c = card("issues/index-rebuild.md");
  const s = await start("indexer", c);
  await says(
    await sessionToken(s),
    "Rebuilding the index from last night's dump.",
    c,
    ["Last night's dump is complete. I didn't check its row count."],
  );
  await stop("indexer", s);
}
// tiler: its last turn failed for good.
const tilerCard = card("issues/tile-seams.md");
{
  const s = await start("tiler", tilerCard);
  await says(
    await sessionToken(s),
    "Re-rendering zoom 14 with a 2-pixel bleed to hide the seams.",
    tilerCard,
    ["The seams come from rounding in the renderer, not from the source data."],
  );
  await R("POST", `/sessions/${s}/state`, {
    state: "asleep",
    // githostd's words for a turn that failed for good (auth's refusalOf reads them).
    why: "its last turn failed: API Error: 529 overloaded\nThe request was retried 3 times.",
  });
}
// docs-bot: asleep on ines's Claude limit until 2 hours from now.
{
  const c = card("issues/api-docs.md");
  const s = await start("docs-bot", c);
  await says(
    await sessionToken(s),
    "Writing the batch lookup's page, with two examples.",
    c,
    [
      "Batch lookups are capped at 100 addresses. Read in the handler; not in the docs yet.",
    ],
  );
  await R("POST", `/sessions/${s}/state`, {
    state: "asleep",
    until: NOW + 2 * 60 * MIN,
  });
}
// pricer: stopped, then started again, and hasn't said anything since.
{
  const c = card("issues/pricing.md");
  const s = await start("pricer", c);
  await says(
    await sessionToken(s),
    "Drafting regional prices from last quarter's volumes.",
    c,
  );
  await stop("pricer", s);
  await start("pricer", c);
}
// mapper: no session githost started; on its own token, naming no card.
await says(
  tokenOf("mapper"),
  "Looking at why eu-west lookups are slow before filing anything.",
  null,
  ["It's the network, not the geocoder. A guess from two traces."],
);

// CORRECT: ines puts router's guess right in a sentence, as a person does after back-word/16: a comment on
// the issue its status named, mentioning it; router answers in its next status and drops the guess.
const numberOf = async (title: string): Promise<number> => {
  for (let tries = 0; tries < 30; tries++) {
    // The list is an array of issues: read as `unknown`, each one's number kept only for its title.
    const open: unknown = await api(
      "GET",
      `/api/v3/repos/${ORG}/${REPO}/issues?state=open&per_page=100`,
    );
    const found = (Array.isArray(open) ? (open as unknown[]) : []).find(
      (i): i is { number: number; title: string } =>
        typeof i === "object" &&
        i !== null &&
        "title" in i &&
        i.title === title &&
        "number" in i &&
        typeof i.number === "number",
    );
    if (found !== undefined) return found.number;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`no issue "${title}" after the push`);
};
await api(
  "POST",
  `/api/v3/repos/${ORG}/${REPO}/issues/${String(await numberOf(routerCard.title))}/comments`,
  {
    body: `@${login("router")} the old store goes read-only on Friday, whatever the copy's state: ops told me this morning. Finish by Thursday.`,
  },
);
// router's session takes the mention in, as githost's plugin does at its next step: it takes and acks
// what's there until nothing is, and the comment then says it heard, and in which session (prod-reach's
// `mentioned`).
/** A take's delivery id: `{delivery: {id} | null}`; undefined when nothing was waiting. */
const deliveryIdOf = (taken: J): string | undefined => {
  const d = taken["delivery"];
  return typeof d === "object" &&
    d !== null &&
    "id" in d &&
    typeof d.id === "string"
    ? d.id
    : undefined;
};
for (let tries = 0, acked = 0; tries < 10; tries++) {
  const id = deliveryIdOf(
    await api("GET", "/api/v3/notifications?wait=5", undefined, routerToken),
  );
  if (id === undefined) {
    if (acked > 0) break;
    continue;
  }
  await api(
    "POST",
    `/api/v3/notifications/deliveries/${id}/ack`,
    {},
    routerToken,
  );
  acked++;
}
await says(
  routerToken,
  "Copying the zoom 10–12 tiles to the new store; 55% done, on course to finish Thursday, before the old store goes read-only Friday (ines).",
  routerCard,
);
// And one still open: ines asks tiler about its guess; its last turn failed, so it hasn't answered.
await api(
  "POST",
  `/api/v3/repos/${ORG}/${REPO}/issues/${String(await numberOf(tilerCard.title))}/comments`,
  {
    body: `@${login("tiler")} the seams are in the source too: the zoom 14 extract from Tuesday has them before any rendering. Look at the data before the bleed.`,
  },
);

writeFileSync(
  join(work, "tonight.json"),
  `${JSON.stringify({ repo: `${ORG}/${REPO}`, order: `${BASE}/${ORG}/${REPO}/projects/board`, agents: agents.map(login) }, null, 2)}\n`,
);
console.log(`seed-tonight: ${BASE}/${ORG}/${REPO}/projects/board`);
