// After an upgrade, the host still takes writes on the state it upgraded (tests/upgrade/run.ts):
// a push to a seeded repository, attributed in its log; a comment on a seeded issue; a new pull
// request whose number follows the seeded ones; and a new agent and repository, whose Durable
// Objects this code makes fresh (schema.ts compares them with the upgraded ones).
// Returns problems as readable lines ([] when all is well).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Manifest, SeedPrincipal } from "./seed.ts";

export async function exercise({
  base,
  admin,
  manifest: m,
  work,
}: {
  base: string;
  admin: string;
  manifest: Manifest;
  work: string;
}): Promise<string[]> {
  const problems: string[] = [];
  mkdirSync(work, { recursive: true });
  async function call(
    method: string,
    path: string,
    body?: unknown,
    token = admin,
  ): Promise<{ status: number; json: unknown }> {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const t = await r.text();
    let json: unknown = null;
    try {
      json = t !== "" ? JSON.parse(t) : null;
    } catch {
      json = t;
    }
    return { status: r.status, json };
  }
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      problems.push(`${what}: ${(e as Error).message}`);
    }
  };
  const expect: (cond: boolean, msg: string) => asserts cond = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: work,
  };
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const botA = m.principals["bot-a"],
    ada = m.principals.ada;
  const remote = (path: string, who: SeedPrincipal) =>
    base.replace(
      "://",
      `://${encodeURIComponent(who.name)}:${encodeURIComponent(who.token)}@`,
    ) + `/${path}.git`;
  const upa = m.repos.upa;
  if (botA === undefined) return ["the manifest has no principal bot-a"];
  if (ada === undefined) return ["the manifest has no principal ada"];
  if (upa === undefined) return ["the manifest has no repository upa"];

  let pushed: string | null = null;
  await step("a push to a seeded repository", async () => {
    const dir = join(work, "upa");
    git(work, ["clone", "-q", remote(upa.git, botA), dir]);
    git(dir, ["checkout", "-q", "-B", "after-upgrade", "origin/wip"]);
    writeFileSync(join(dir, "AFTER.md"), "written after the upgrade\n");
    git(dir, ["add", "-A"]);
    git(dir, [
      "-c",
      "user.name=bot-a",
      "-c",
      "user.email=bot-a@githost",
      "commit",
      "-qm",
      "After the upgrade",
    ]);
    pushed = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["push", "-q", "origin", "after-upgrade"]);
    const remoteRefs = git(work, [
      "ls-remote",
      remote(upa.git, botA),
      "refs/heads/after-upgrade",
    ]);
    expect(
      remoteRefs.startsWith(pushed),
      `ls-remote shows ${remoteRefs !== "" ? remoteRefs : "nothing"}, not ${pushed}`,
    );
    const log = await call("GET", `/acceptance/repos/${upa.name}/log`);
    const last = (Array.isArray(log.json) ? log.json.at(-1) : null) as {
      agent?: string;
      new?: string;
    } | null;
    expect(
      last?.agent === "bot-a" && last?.new === pushed,
      `the log's last entry is ${JSON.stringify(last)}`,
    );
  });

  await step("a comment on a seeded issue", async () => {
    const n = m.issues!.upa?.crash;
    expect(n !== undefined, "the manifest has no seeded issue upa/crash");
    const r = await call(
      "POST",
      `${upa.v3}/issues/${n}/comments`,
      { body: "Still here after the upgrade." },
      ada.token,
    );
    expect(
      r.status === 201,
      `POST comment → ${r.status} ${JSON.stringify(r.json)}`,
    );
    const list = await call(
      "GET",
      `${upa.v3}/issues/${n}/comments?per_page=100`,
      undefined,
      ada.token,
    );
    const seededComments = m.issueComments!.upa?.[n];
    expect(
      seededComments !== undefined,
      `the manifest has no comments seeded on issue ${n}`,
    );
    expect(
      Array.isArray(list.json) &&
        list.json.length === seededComments.length + 1,
      `issue ${n} has ${(list.json as unknown[] | null)?.length} comments`,
    );
  });

  await step("a new pull request numbered after the seeded ones", async () => {
    expect(pushed !== null, "no branch pushed");
    const r = await call(
      "POST",
      `${upa.v3}/pulls`,
      {
        title: "After the upgrade",
        head: "after-upgrade",
        base: "main",
        body: "",
      },
      botA.token,
    );
    expect(
      r.status === 201,
      `POST pull → ${r.status} ${JSON.stringify(r.json)}`,
    );
    const issues = m.issues!.upa,
      pulls = m.pulls!.upa;
    expect(
      issues !== undefined && pulls !== undefined,
      "the manifest has no seeded issues or pulls on upa",
    );
    const seeded = [...Object.values(issues), ...Object.values(pulls)];
    const pulled = (r.json as { number: number }).number;
    expect(
      pulled > Math.max(...seeded),
      `new pull #${pulled} reuses a number (seeded up to #${Math.max(...seeded)})`,
    );
  });

  await step("a new agent and repository", async () => {
    const a = await call("POST", "/acceptance/agents", { name: "fresh-agent" });
    expect(a.status === 201 || a.status === 200, `agent → ${a.status}`);
    const r = await call("POST", "/acceptance/repos", {
      name: "fresh",
      writers: ["fresh-agent"],
      readers: [],
    });
    expect(
      r.status === 201 || r.status === 200,
      `repo → ${r.status} ${JSON.stringify(r.json)}`,
    );
    const i = await call(
      "POST",
      "/api/v3/repos/acceptance/fresh/issues",
      { title: "fresh" },
      (a.json as { token: string }).token,
    );
    expect(i.status === 201, `issue → ${i.status} ${JSON.stringify(i.json)}`);
    expect(
      (i.json as { number: number }).number === 1,
      `a new repository's first issue is #${(i.json as { number: number }).number}`,
    );
  });
  return problems;
}
