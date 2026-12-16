#!/usr/bin/env node
// The limits on what one account makes, whatever its plan (docs/using/limits.md), on the running
// system: a site administrator signed in changes one for one account, and a token can't; past a
// limit, a request is refused with code instance_limit, in words that say an administrator can
// raise it; set back to the default, it goes through.
//   node tests/api/caps.ts --serve     (its own serve:system on a free port)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type System } from "./system.ts";
import { obj } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/caps.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-caps-"));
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

async function run(system: System): Promise<void> {
  const send = async (
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string }> => {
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
  ): Promise<Record<string, unknown>> => {
    const r = await send(credential, method, path, body);
    if (r.status !== status)
      throw new Error(
        `${method} ${path}: ${String(r.status)}, not ${String(status)}: ${r.text.slice(0, 300)}`,
      );
    return r.text === "" ? {} : obj(JSON.parse(r.text));
  };
  /** A refusal at a limit: 422, code instance_limit, its type, and the administrator named. */
  const refusedAt = (body: Record<string, unknown>, type: string): void => {
    if (body["code"] !== "instance_limit" || body["type"] !== type)
      throw new Error(`refused as ${JSON.stringify(body)}`);
    if (
      !String(body["message"]).includes(
        "ask a site administrator to raise the limit",
      )
    )
      throw new Error(`its words: ${String(body["message"])}`);
  };

  const admin = system.admin;
  const tess = await system.person("tess");
  const caps = "/api/v3/admin/accounts/tess/caps";

  await check(
    "a site administrator changes one account's limit signed in, and not with a token; anyone else gets 404",
    async () => {
      const read = await want(200, admin.session, "GET", caps);
      const agents = obj(obj(read["caps"])["agents"]);
      if (agents["limit"] !== 500 || agents["default"] !== 500)
        throw new Error(`agents: ${JSON.stringify(agents)}`);
      const token = await want(403, admin.token, "PUT", caps, { agents: 1 });
      if (token["type"] !== "sign-in-required")
        throw new Error(`a token's refusal: ${JSON.stringify(token)}`);
      await want(404, tess.session, "PUT", caps, { agents: 1_000 });
      await want(422, admin.session, "PUT", caps, { agent: 1 });
      const set = await want(200, admin.session, "PUT", caps, {
        agents: 1,
        repositories: 1,
        reason: "a test",
      });
      const changed = obj(obj(obj(set["caps"])["agents"])["changed"]);
      if (changed["by"] !== admin.login || changed["reason"] !== "a test")
        throw new Error(`the change: ${JSON.stringify(changed)}`);
    },
  );

  await check(
    "past a limit, an agent or a repository is refused with instance_limit, and goes through once it's set back",
    async () => {
      await want(201, tess.token, "POST", "/api/v3/user/agents", {
        name: "first",
      });
      refusedAt(
        await want(422, tess.token, "POST", "/api/v3/user/agents", {
          name: "second",
        }),
        "too_many_agents",
      );
      await want(201, tess.token, "POST", "/api/v3/user/repos", {
        name: "one",
      });
      refusedAt(
        await want(422, tess.token, "POST", "/api/v3/user/repos", {
          name: "two",
        }),
        "too_many_repositories",
      );
      await want(200, admin.session, "PUT", caps, {
        agents: null,
        repositories: null,
      });
      await want(201, tess.token, "POST", "/api/v3/user/agents", {
        name: "second",
      });
      await want(201, tess.token, "POST", "/api/v3/user/repos", {
        name: "two",
      });
    },
  );
}

let system: System | undefined;
try {
  system = await startSystem({ tmp, port: await servePort(), token: "caps" });
  await run(system);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
