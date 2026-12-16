#!/usr/bin/env node
// A deleted repository brought back, or deleted for good, by the people its owner answers to: a
// person's own, and an organization's by any of its owners (not only the one who made it), while a
// member of the organization can't. Its Tenant unlists a deleted repository, so these can't rest on
// the roles the Tenant answers for a live one.
//   node tests/api/org-restore.ts --serve     (its own serve:system on a free port)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Person, type System } from "./system.ts";
import { arr, num, obj } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/org-restore.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-org-restore-"));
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

interface Answer {
  readonly status: number;
  readonly text: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(system: System): Promise<void> {
  const send = async (
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Answer> => {
    const r = await fetch(system.base + path, {
      method,
      headers: {
        Authorization: `Bearer ${credential}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, text: await r.text() };
  };
  const want = async (
    status: number,
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<string> => {
    const r = await send(credential, method, path, body);
    if (r.status !== status)
      throw new Error(
        `${method} ${path}: ${String(r.status)}, not ${String(status)}: ${r.text.slice(0, 300)}`,
      );
    return r.text;
  };
  /** The deleted list at `path` until it has (or hasn't) `name`: its id, or undefined. */
  const deletedId = async (
    who: Person,
    path: string,
    name: string,
    listed: boolean,
  ): Promise<number | undefined> => {
    for (let i = 0; i < 60; i++) {
      const rows = arr(JSON.parse(await want(200, who.token, "GET", path)));
      const row = rows.map((r) => obj(r)).find((r) => r["name"] === name);
      if ((row !== undefined) === listed)
        return row === undefined ? undefined : num(row["id"]);
      await sleep(500);
    }
    throw new Error(
      `${name} ${listed ? "never listed" : "still listed"} at ${path}`,
    );
  };

  const ines = await system.person("ines");
  const oona = await system.person("oona");
  const milo = await system.person("milo");
  const org = "geo";
  await want(201, ines.token, "POST", "/api/orgs", { login: org });
  // oona an owner (GitHub's "admin") who didn't make the organization, milo a member.
  for (const [who, role] of [
    [oona, "admin"],
    [milo, "member"],
  ] as const) {
    await want(
      200,
      ines.token,
      "PUT",
      `/api/v3/orgs/${org}/memberships/${who.login}`,
      {
        role,
      },
    );
    await want(
      200,
      who.token,
      "PATCH",
      `/api/v3/user/memberships/orgs/${org}`,
      {
        state: "active",
      },
    );
  }
  const list = `/api/v3/orgs/${org}/deleted-repos`;

  await check(
    "an organization's owners restore its deleted repository, and a member can't",
    async () => {
      await want(201, ines.token, "POST", `/api/v3/orgs/${org}/repos`, {
        name: "atlas",
      });
      await want(204, ines.token, "DELETE", `/api/v3/repos/${org}/atlas`);
      const id = await deletedId(ines, list, "atlas", true);
      const path = `/api/v3/deleted-repos/${String(id)}`;
      await want(404, milo.token, "POST", `${path}/restore`);
      // An owner who didn't make the organization, as well as the one who did.
      await want(200, oona.token, "POST", `${path}/restore`);
      await deletedId(ines, list, "atlas", false);
      await want(200, milo.token, "GET", `/api/v3/repos/${org}/atlas`);
    },
  );

  await check(
    "an organization's owner deletes its repository for good, signed in, and not with a token",
    async () => {
      await want(201, ines.token, "POST", `/api/v3/orgs/${org}/repos`, {
        name: "atlas-2",
      });
      await want(204, ines.token, "DELETE", `/api/v3/repos/${org}/atlas-2`);
      const id = await deletedId(ines, list, "atlas-2", true);
      const path = `/api/v3/deleted-repos/${String(id)}`;
      await want(404, milo.session, "DELETE", path);
      const token = await want(403, oona.token, "DELETE", path);
      if (!token.includes("sign-in-required"))
        throw new Error(`a token's refusal: ${token}`);
      await want(202, oona.session, "DELETE", path);
      await deletedId(ines, list, "atlas-2", false);
    },
  );

  await check("a person restores their own deleted repository", async () => {
    await want(201, ines.token, "POST", "/api/v3/user/repos", {
      name: "notes",
    });
    await want(204, ines.token, "DELETE", "/api/v3/repos/ines/notes");
    const id = await deletedId(
      ines,
      "/api/v3/user/deleted-repos",
      "notes",
      true,
    );
    await want(
      404,
      oona.token,
      "POST",
      `/api/v3/deleted-repos/${String(id)}/restore`,
    );
    await want(
      200,
      ines.token,
      "POST",
      `/api/v3/deleted-repos/${String(id)}/restore`,
    );
    await want(200, ines.token, "GET", "/api/v3/repos/ines/notes");
  });
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "org-restore",
  });
  await run(system);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
