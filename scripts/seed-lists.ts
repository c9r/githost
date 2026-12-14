#!/usr/bin/env node
// `node scripts/seed-lists.ts <workdir>`: after scripts/seed-demo.ts (its <workdir>/seed.json), make
// lists longer than a page, to see paging, "N more" rows and bounded counts work (docs/contributing/
// ui.md "Long lists"). BASE and ACCEPTANCE_TOKEN as seed-demo's. Idempotent enough to run twice
// (creations that exist already are skipped). What it makes, each past the page that shows it:
// - the org `routing`: 130 members (agents it owns), 60 teams, the first team with 120 members;
// - atlas: 130 labels, 250 comments on issue 1, a pull request of 230 commits (branch lists/long)
//   with 130 check runs on its head;
// - crowd: a repository with 121 direct collaborators.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
// ONLY=org,labels,comments,commits,checks: just those parts (to add one to a host seeded before it existed).
const ONLY = process.env.ONLY?.split(",");
const want = (part: string) => ONLY === undefined || ONLY.includes(part);
const work = process.argv[2];
if (work === undefined) {
  console.error("usage: node scripts/seed-lists.ts <workdir>");
  process.exit(2);
}
const seed = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as {
  human: string;
  token: string;
};

async function api(
  method: string,
  path: string,
  body?: unknown,
  token = seed.token,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  if (res.status >= 400 && res.status !== 409 && res.status !== 422)
    console.warn(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, json };
}

/** Run `n` calls `width` at a time. */
async function each(
  n: number,
  width: number,
  f: (i: number) => Promise<unknown>,
) {
  for (let i = 0; i < n; i += width)
    await Promise.all(
      Array.from({ length: Math.min(width, n - i) }, (_, k) => f(i + k)),
    );
}

const pad = (i: number) => String(i).padStart(3, "0");

// ---- the org: members, teams, a big team
if (want("org")) {
  await each(130, 8, async (i) => {
    const login = `routing-crew-${pad(i)}`;
    await api("POST", "/api/v3/orgs/routing/agents", {
      login,
      name: `Crew ${i}`,
    });
    await api("PUT", `/api/orgs/routing/members/${login}`, { role: "member" });
  });
  await each(60, 8, (i) =>
    api("POST", "/api/v3/orgs/routing/teams", { name: `squad-${pad(i)}` }),
  );
  await each(120, 8, (i) =>
    api(
      "PUT",
      `/api/v3/orgs/routing/teams/squad-000/memberships/routing-crew-${pad(i)}`,
      {},
    ),
  );
}

// ---- atlas: labels and a long conversation
if (want("labels"))
  await each(130, 8, (i) =>
    api("POST", "/api/repos/atlas/labels", {
      name: `area-${pad(i)}`,
      color: ["d73a4a", "0e8a16", "1d76db", "fbca04", "5319e7"][i % 5],
    }),
  );
if (want("comments"))
  await each(250, 4, (i) =>
    api("POST", "/api/repos/atlas/issues/1/comments", {
      body: `Note ${i + 1} on the long conversation.`,
    }),
  );
// ---- crowd: a repository with 120 direct collaborators (acceptance agents as writers)
if (want("collaborators")) {
  const ADMIN = process.env.ACCEPTANCE_TOKEN ?? "";
  const writers = Array.from({ length: 120 }, (_, i) => `crowd-${pad(i)}`);
  await each(writers.length, 8, (i) =>
    api("POST", "/acceptance/agents", { name: writers[i] }, ADMIN),
  );
  await api(
    "POST",
    "/acceptance/repos",
    { name: "crowd", writers: [seed.human, ...writers], readers: [] },
    ADMIN,
  );
}

// ---- atlas: a pull request of 230 commits
if (want("commits")) {
  const dir = mkdtempSync(join(tmpdir(), "seed-lists-"));
  const remote = `${BASE.replace("://", `://${seed.human}:${seed.token}@`)}/atlas.git`;
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", dir, ...a], {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: seed.human,
        GIT_AUTHOR_EMAIL: `${seed.human}@example.com`,
        GIT_COMMITTER_NAME: seed.human,
        GIT_COMMITTER_EMAIL: `${seed.human}@example.com`,
      },
    });
  execFileSync("git", ["clone", "-q", remote, dir]);
  git("checkout", "-q", "-b", "lists/long");
  for (let i = 1; i <= 230; i++)
    git("commit", "-q", "--allow-empty", "-m", `Step ${i} of the long branch`);
  git("push", "-q", "origin", "lists/long");
  await api("POST", "/api/v3/repos/acceptance/atlas/pulls", {
    title: "A long branch: 230 commits",
    head: "lists/long",
    base: "main",
    body: "To see a long Commits tab.",
  });
}
// ---- atlas: 130 check runs on the long branch's head, a few failing and running
if (want("checks")) {
  const branch = (
    await api("GET", "/api/v3/repos/acceptance/atlas/branches/lists%2Flong")
  ).json as { commit?: { sha: string } } | null;
  const sha = branch?.commit?.sha;
  if (sha === undefined)
    console.warn("checks: no branch lists/long; seed commits first");
  else
    await each(130, 10, (i) =>
      api("POST", "/api/v3/repos/acceptance/atlas/check-runs", {
        name: `suite-${pad(i)}`,
        head_sha: sha,
        status: i % 41 === 7 ? "in_progress" : "completed",
        ...(i % 41 === 7
          ? {}
          : { conclusion: i % 50 === 3 ? "failure" : "success" }),
        output: {
          title: i % 50 === 3 ? "2 tests failed" : "All passed",
          summary: "",
        },
      }),
    );
}
console.log("seeded long lists");
