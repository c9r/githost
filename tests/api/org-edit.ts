#!/usr/bin/env node
// GitHub's PATCH /orgs/:org on the running system: an owner sets the organization's name,
// description and base role, and reads them back; a field githost doesn't keep is refused, naming
// it, with nothing changed; a member, and an owner's agent, can't change it.
//   node tests/api/org-edit.ts --serve     (its own serve:system on a free port)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type System } from "./system.ts";
import { obj } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/org-edit.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-org-edit-"));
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

async function run(system: System): Promise<void> {
  const want = async (
    status: number,
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Readonly<Record<string, unknown>>> => {
    const r = await fetch(system.base + path, {
      method,
      headers: {
        Authorization: `Bearer ${credential}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer: Answer = { status: r.status, text: await r.text() };
    if (answer.status !== status)
      throw new Error(
        `${method} ${path}: ${String(answer.status)}, not ${String(status)}: ${answer.text.slice(0, 300)}`,
      );
    return answer.text === "" ? {} : obj(JSON.parse(answer.text));
  };

  const ines = await system.person("ines");
  const milo = await system.person("milo");
  const org = "geo";
  const path = `/api/v3/orgs/${org}`;
  await want(201, ines.token, "POST", "/api/orgs", { login: org });
  await want(200, ines.token, "PUT", `${path}/memberships/${milo.login}`, {
    role: "member",
  });
  await want(200, milo.token, "PATCH", `/api/v3/user/memberships/orgs/${org}`, {
    state: "active",
  });

  await check(
    "an owner sets the name, description and base role, and reads them back",
    async () => {
      const set = await want(200, ines.token, "PATCH", path, {
        name: "Geography",
        description: "Maps and places",
        default_repository_permission: "read",
        members_can_create_repositories: false,
      });
      const read = await want(200, ines.token, "GET", path);
      for (const answer of [set, read])
        for (const [field, value] of [
          ["name", "Geography"],
          ["description", "Maps and places"],
          ["default_repository_permission", "read"],
        ] as const)
          if (answer[field] !== value)
            throw new Error(
              `${field}: ${JSON.stringify(answer[field])}, not ${value}`,
            );
      const cleared = await want(200, ines.token, "PATCH", path, {
        description: null,
      });
      if (cleared["description"] !== null || cleared["name"] !== "Geography")
        throw new Error(`cleared: ${JSON.stringify(cleared)}`);
    },
  );

  await check(
    "a field githost doesn't keep is refused 422 and named, and nothing changes",
    async () => {
      const refused = await want(422, ines.token, "PATCH", path, {
        name: "Not this",
        billing_email: "pay@example.com",
      });
      if (!JSON.stringify(refused["message"]).includes("billing_email"))
        throw new Error(`the refusal: ${JSON.stringify(refused)}`);
      const read = await want(200, ines.token, "GET", path);
      if (read["name"] !== "Geography")
        throw new Error(`name changed to ${JSON.stringify(read["name"])}`);
    },
  );

  await check("a member, and an owner's agent, can't change it", async () => {
    const scout = await system.agentOf(ines, "scout");
    for (const who of [milo.token, scout.token]) {
      const r = await fetch(system.base + path, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${who}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ description: "theirs" }),
      });
      if (r.status !== 403 && r.status !== 404)
        throw new Error(`${String(r.status)}: ${await r.text()}`);
    }
    const read = await want(200, ines.token, "GET", path);
    if (read["description"] !== null)
      throw new Error(`description: ${JSON.stringify(read["description"])}`);
  });
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "org-edit",
  });
  await run(system);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
