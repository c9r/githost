#!/usr/bin/env node
// Names claimed at the same moment on the running system: D1's unique indexes decide, with no object
// every create goes through, so however many ask at once one gets the name, the rest are told it's
// taken, and what they'd reserved is given back.
//   node tests/api/name-races.ts --serve     (its own serve:system on a free port)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";
import { obj, str } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/name-races.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-name-races-"));
let failures = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${String(Date.now() - t)} ms)`);
  } catch (e) {
    failures++;
    const why = `${name}: ${(e as Error).message}`;
    console.log(`FAIL ${why}`);
    // On GitHub's machines, where the run's page lists it without opening the log.
    if (process.env["GITHUB_ACTIONS"] === "true")
      console.log(`::error::${why.replaceAll("\n", "%0A")}`);
  }
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

const ROUNDS = 5;

/** One of `answers` made it and the rest were refused as taken. → the one that did. */
function oneOf(answers: readonly Answer[], what: string): Answer {
  const made = answers.filter((a) => a.status < 300);
  const taken = answers.filter((a) => a.status === 409 || a.status === 422);
  const won = made[0];
  if (
    won === undefined ||
    made.length !== 1 ||
    taken.length !== answers.length - 1
  )
    throw new Error(
      `${what}: ${answers.map((a) => `${String(a.status)} ${a.text.slice(0, 200)}`).join(" | ")}`,
    );
  return won;
}

async function run(system: System): Promise<void> {
  const send = async (
    who: Account,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Answer> => {
    const r = await fetch(system.base + path, {
      method,
      headers: {
        Authorization: `Bearer ${who.token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, text: await r.text() };
  };
  const ok = async (who: Account, path: string): Promise<unknown> => {
    const r = await send(who, "GET", path);
    if (r.status !== 200)
      throw new Error(`GET ${path}: ${String(r.status)} ${r.text}`);
    return JSON.parse(r.text) as unknown;
  };
  const ann = await system.person("ann");
  const ben = await system.person("ben");

  await check(
    "a repository's name, asked for four times at once in two spellings, is one repository, and counts once",
    async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const won = oneOf(
          await Promise.all(
            ["Cat", "cat", "CAT", "cat"].map((n) =>
              send(ann, "POST", "/api/v3/user/repos", {
                name: n + String(i),
                private: true,
              }),
            ),
          ),
          `round ${String(i)}`,
        );
        const made = obj(JSON.parse(won.text));
        const read = obj(await ok(ann, `/api/v3/repos/ann/cat${String(i)}`));
        if (read["id"] !== made["id"] || read["name"] !== made["name"])
          throw new Error(
            `the name answers ${String(read["id"])}, not the one made`,
          );
      }
      const listed = (
        (await ok(ann, "/api/v3/user/repos?per_page=100")) as readonly {
          readonly name: string;
        }[]
      ).filter((r) => /^cat\d+$/i.test(r.name));
      if (listed.length !== ROUNDS)
        throw new Error(
          `${String(listed.length)} repositories listed, of ${String(ROUNDS)} made`,
        );
    },
  );

  await check(
    "two repositories renamed to one name at once: one has it, the other keeps its own",
    async () => {
      const ids = new Map<string, unknown>();
      for (const n of ["left", "right"]) {
        const full = await system.repo(ann, n);
        ids.set(n, obj(await ok(ann, `/api/v3/repos/${full}`))["id"]);
      }
      const won = oneOf(
        await Promise.all(
          ["left", "right"].map((n) =>
            send(ann, "PATCH", `/api/v3/repos/ann/${n}`, { name: "middle" }),
          ),
        ),
        "renames",
      );
      const id = obj(JSON.parse(won.text))["id"];
      const kept = id === ids.get("left") ? "right" : "left";
      const middle = obj(await ok(ann, "/api/v3/repos/ann/middle"));
      const other = obj(await ok(ann, `/api/v3/repos/ann/${kept}`));
      if (middle["id"] !== id || other["id"] !== ids.get(kept))
        throw new Error("a name answers the wrong repository");
      if (str(other["name"]) !== kept)
        throw new Error(`the other is now ${str(other["name"])}`);
    },
  );

  await check(
    "an organization's login, asked for by two people at once, is one organization, and its owner is who got it",
    async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const login = `crew${String(i)}`;
        const answers = await Promise.all(
          [ann, ben].map((who) => send(who, "POST", "/api/orgs", { login })),
        );
        const won = oneOf(answers, `round ${String(i)}`);
        const [owner, other] = won === answers[0] ? [ann, ben] : [ben, ann];
        const orgs = async (who: Account) =>
          (
            (await ok(who, "/api/v3/user/orgs")) as readonly {
              readonly login: string;
            }[]
          ).some((o) => o.login === login);
        if (!(await orgs(owner)) || (await orgs(other)))
          throw new Error(`${login} is listed for the wrong person`);
      }
    },
  );

  await check(
    "an agent's name, asked for three times at once, is one agent",
    async () => {
      oneOf(
        await Promise.all(
          ["Bot", "bot", "bot"].map((name) =>
            send(ann, "POST", "/api/v3/user/agents", { name }),
          ),
        ),
        "agents",
      );
    },
  );
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "races",
  });
  await run(system);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
