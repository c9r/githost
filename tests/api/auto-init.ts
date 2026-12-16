#!/usr/bin/env node
// GitHub's auto_init on the running system: a repository made with it, by a person or in an
// organization, has a first commit on its default branch with a README.md (what
// `gh repo create --add-readme` asks for), which the API reads and git clones.
//   node tests/api/auto-init.ts --serve     (its own serve:system on a free port)
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type System } from "./system.ts";
import { obj } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/auto-init.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-auto-init-"));
let failures = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${String(Date.now() - t)} ms)`);
  } catch (e) {
    failures++;
    const why = `${name}: ${e instanceof Error ? e.message : String(e)}`;
    console.log(`FAIL ${why}`);
    if (process.env["GITHUB_ACTIONS"] === "true")
      console.log(`::error::${why.replaceAll("\n", "%0A")}`);
  }
}

async function want(
  system: System,
  status: number,
  credential: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Readonly<Record<string, unknown>>> {
  const r = await fetch(system.base + path, {
    method,
    headers: {
      Authorization: `Bearer ${credential}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  if (r.status !== status)
    throw new Error(
      `${method} ${path}: ${String(r.status)}, not ${String(status)}: ${text.slice(0, 300)}`,
    );
  return text === "" ? {} : obj(JSON.parse(text));
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(`git ${args.join(" ")}: ${stderr}`));
    });
  });
}

async function run(system: System): Promise<void> {
  const ines = await system.person("ines");
  await want(system, 201, ines.token, "POST", "/api/orgs", { login: "geo" });

  for (const [where, owner] of [
    ["/api/v3/user/repos", "ines"],
    ["/api/v3/orgs/geo/repos", "geo"],
  ] as const)
    await check(
      `${where} with auto_init has a README on its default branch`,
      async () => {
        const made = await want(system, 201, ines.token, "POST", where, {
          name: "atlas",
          description: "Maps and places",
          auto_init: true,
        });
        const branch = String(made["default_branch"]);
        const readme = await want(
          system,
          200,
          ines.token,
          "GET",
          `/api/v3/repos/${owner}/atlas/contents/README.md`,
        );
        const text = Buffer.from(
          String(readme["content"]),
          "base64",
        ).toString();
        if (text !== "# atlas\n\nMaps and places\n")
          throw new Error(`README.md: ${JSON.stringify(text)}`);
        const dir = join(tmp, owner);
        const url = new URL(system.base);
        url.username = "x";
        url.password = ines.token;
        url.pathname = `/${owner}/atlas.git`;
        await git(tmp, "clone", "-q", url.toString(), dir);
        const head = (
          await git(dir, "rev-parse", "--abbrev-ref", "HEAD")
        ).trim();
        if (head !== branch) throw new Error(`cloned ${head}, not ${branch}`);
        if (readFileSync(join(dir, "README.md"), "utf8") !== text)
          throw new Error("the clone's README.md differs");
      },
    );

  await check("without auto_init, a repository is empty", async () => {
    await want(system, 201, ines.token, "POST", "/api/v3/user/repos", {
      name: "blank",
      auto_init: false,
    });
    await want(
      system,
      404,
      ines.token,
      "GET",
      "/api/v3/repos/ines/blank/contents/README.md",
    );
  });
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "auto-init",
  });
  await run(system);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
