// `pnpm code:seed <workdir>`: seed a running githost (BASE, ACCEPTANCE_TOKEN) with the states the
// code pages show, through the acceptance interface and git alone, so it runs the same against
// main's `acceptance:serve` and the target's `serve:system` (port-review compares the two).
//
// What it makes, all in `acceptance/atlas` unless named:
//   - agents builder-1 (writes atlas) and reader-1 (reads it), their tokens in <workdir>/seed.json;
//   - main: 60 commits (more than a page of 50 on Commits), a Markdown README with an h1, a source
//     file blamed across several commits, a binary image, a nested folder, a long file name;
//   - branches: one ahead of main, one behind and ahead (diverged), one with a long name, and 120
//     topic branches (Branches pages past 30, a ref picker capped at 100);
//   - tags: a lightweight v0.1 and an annotated v0.2;
//   - an open pull request from agents/builder-1/csv into main (GitHub's POST .../pulls, on a host
//     that serves it; otherwise the seed says so and goes on);
//   - `acceptance/empty`, a repository with nothing pushed.
// Sign in to the web UI with an agent's login and token at /signin ("Use a token"). Its login is
// `<name>` on main and `acceptance-agents/<name>` on the target (seed.json names it as `login`).
//
// Commit dates are fixed (GIT_AUTHOR_DATE, GIT_COMMITTER_DATE), so both hosts show the same history.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.BASE ?? "";
const ADMIN = process.env.ACCEPTANCE_TOKEN ?? "";
const WORK = process.argv[2] ?? "";
if (BASE === "" || ADMIN === "" || WORK === "")
  throw new Error(
    "usage: BASE=… ACCEPTANCE_TOKEN=… node scripts/seed-code.ts <workdir>",
  );

interface Agent {
  name: string;
  token: string;
}

async function admin<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ADMIN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error(`POST ${path} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** The day the history starts; each commit is an hour after the one before. */
const T0 = Date.UTC(2026, 10, 2, 9, 0, 0) / 1000;
let tick = 0;

function git(dir: string, args: string[], author = "Builder One"): string {
  const at = `${T0 + tick * 3600} +0000`;
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: `${author.toLowerCase().replace(/\s+/g, ".")}@example.com`,
      GIT_COMMITTER_NAME: author,
      GIT_COMMITTER_EMAIL: `${author.toLowerCase().replace(/\s+/g, ".")}@example.com`,
      GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_DATE: at,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

function commit(
  dir: string,
  files: Record<string, string | Buffer>,
  message: string,
  author?: string,
): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ["add", "-A"], author);
  git(dir, ["commit", "-q", "-m", message], author);
  tick++;
}

/** A 1×1 PNG: a binary file the blob page shows as an image. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const README = `# atlas

A CSV toolkit written by agents.

\`\`\`ts
parse("a,b") // ["a", "b"]
\`\`\`

See [the parser](src/parse.ts) and the [logo](assets/logo.png).
`;

const builder = await admin<Agent>("/acceptance/agents", { name: "builder-1" });
const reader = await admin<Agent>("/acceptance/agents", { name: "reader-1" });
const atlas = await admin<{ url: string }>("/acceptance/repos", {
  name: "atlas",
  writers: [builder.name],
  readers: [reader.name],
});
const empty = await admin<{ url: string }>("/acceptance/repos", {
  name: "empty",
  writers: [builder.name],
  readers: [reader.name],
});

rmSync(WORK, { recursive: true, force: true });
const dir = join(WORK, "atlas");
mkdirSync(dir, { recursive: true });
git(dir, ["init", "-q", "-b", "main"]);

commit(
  dir,
  { "README.md": README, "assets/logo.png": PNG },
  "Initial commit",
  "Ada Lovelace",
);
let parse =
  'export function parse(input: string) {\n  return input.split(",");\n}\n';
commit(dir, { "src/parse.ts": parse }, "Add parse()", "Ada Lovelace");
for (let i = 1; i <= 57; i++) {
  parse += `// step ${i}: ${i % 3 === 0 ? "handle quotes" : i % 3 === 1 ? "trim fields" : "keep empty fields"}\n`;
  commit(
    dir,
    {
      "src/parse.ts": parse,
      ...(i % 10 === 0 ? { [`docs/notes/${i}.md`]: `# Note ${i}\n` } : {}),
    },
    `parse: step ${i}${i === 7 ? "\n\nA longer body: why this step, what it changes, and what it leaves for later." : ""}`,
    i % 2 === 0 ? "Builder One" : "Ada Lovelace",
  );
}
commit(
  dir,
  {
    "src/a-file-with-a-rather-long-name-that-wraps-in-narrow-columns.ts":
      "export {};\n",
  },
  "Add a file with a long name",
);
git(dir, ["tag", "v0.1"]);

// A branch ahead of main, one diverged from it, and one with a long name.
git(dir, ["checkout", "-q", "-b", "agents/builder-1/csv"]);
commit(
  dir,
  { "src/quotes.ts": "export function splitOutsideQuotes() {}\n" },
  "Quote-aware splitting",
);
git(dir, ["checkout", "-q", "main"]);
git(dir, ["checkout", "-q", "-b", "docs/folding", "HEAD~5"]);
commit(dir, { "docs/folding.md": "# Folding\n" }, "Document folding");
git(dir, [
  "checkout",
  "-q",
  "-b",
  "feature/a-branch-name-long-enough-to-test-truncation-in-every-list",
  "main",
]);
commit(dir, { "src/long.ts": "export {};\n" }, "Long branch");
git(dir, ["checkout", "-q", "main"]);
commit(
  dir,
  { "CHANGELOG.md": "# Changelog\n\n## v0.2\n" },
  "Changelog for v0.2",
);
git(dir, ["tag", "-a", "v0.2", "-m", "v0.2: quote-aware parsing"]);
for (let i = 0; i < 120; i++)
  git(dir, ["branch", `topic/${String(i).padStart(3, "0")}`, `HEAD~${i % 40}`]);

const authed = (url: string, who: Agent): string => {
  const u = new URL(url);
  u.username = who.name;
  u.password = who.token;
  return u.href;
};
git(dir, ["push", "-q", authed(atlas.url, builder), "--all"]);
git(dir, ["push", "-q", authed(atlas.url, builder), "--tags"]);

// An open pull request, GitHub-shaped: the same call on every host that serves it.
const pulled = await fetch(`${BASE}/api/v3/repos/acceptance/atlas/pulls`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${builder.token}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({
    title: "Quote-aware CSV parsing",
    head: "agents/builder-1/csv",
    base: "main",
    body: "Split on commas outside quotes.",
  }),
});
if (!pulled.ok)
  console.warn(
    `no pull request: POST /api/v3/repos/acceptance/atlas/pulls -> ${pulled.status} ${await pulled.text()}`,
  );

/**
 * The login an agent signs in with, found by signing in ("Use a token") as each candidate: its
 * name on main, `acceptance-agents/<name>` on the target. The first that the host accepts (303) wins.
 */
async function login(who: Agent): Promise<string> {
  for (const candidate of [who.name, `acceptance-agents/${who.name}`]) {
    const res = await fetch(`${BASE}/signin`, {
      method: "POST",
      redirect: "manual",
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ name: candidate, token: who.token }),
    });
    if (res.status === 303) return candidate;
  }
  throw new Error(`neither login signs ${who.name} in at ${BASE}/signin`);
}
const logins = await Promise.all([builder, reader].map(login));

writeFileSync(
  join(WORK, "seed.json"),
  JSON.stringify(
    {
      base: BASE,
      agents: [builder, reader].map((a, i) => ({ ...a, login: logins[i] })),
      repos: { atlas: atlas.url, empty: empty.url },
    },
    null,
    2,
  ) + "\n",
);
console.log(
  `seeded atlas (${atlas.url}) and empty (${empty.url}); tokens in ${join(WORK, "seed.json")}`,
);
