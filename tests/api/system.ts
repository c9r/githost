// The system as the API's suites use it: `pnpm serve:system` on a port of the run's own, its first
// site administrator claimed as an operator does (tests/signin/claim.ts), and the people, agents,
// repositories and grants a check needs, made by the routes anyone would use. Nothing here is a test
// door: an account's limits are set through the administrator's own form.
//
//   const system = await startSystem({ tmp, port, token });
//   const pia = await system.person("pia");               // {login, token, session}
//   const bot = await system.agentOf(pia, "bot");         // {login: "pia/bot", token}
//   const repo = await system.repo(pia, "r", { private: true });  // "pia/r"
//   await system.grant(repo, pia, bot.login, "push");
//   await system.stop();
//
// Node built-ins only, besides the mock IdP.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { must, obj, str } from "./types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** An account and its full token. */
export interface Account {
  readonly login: string;
  readonly token: string;
}

/** A person: also signed in, for what a token may not do (answering an invitation). */
export interface Person extends Account {
  readonly session: string;
}

/** What an administrator sets on an account (docs/api/rate-limits.md); null or absent: the default. */
export interface Caps {
  readonly core?: number | undefined;
  readonly graphql?: number | undefined;
  readonly writes_per_minute?: number | undefined;
  readonly writes_per_hour?: number | undefined;
}

export type Permission = "pull" | "triage" | "push" | "maintain" | "admin";

export interface System {
  readonly base: string;
  /** The first site administrator. */
  readonly admin: Person;
  /**
   * A person the administrator makes, signed in by the administrator's link; with `admin`, a site
   * administrator too (made by POST /api/principals, as a restore makes one).
   */
  readonly person: (
    login: string,
    options?: { readonly admin?: boolean | undefined },
  ) => Promise<Person>;
  /** An agent `owner` makes; its login is `<owner>/<name>`. */
  readonly agentOf: (owner: Account, name: string) => Promise<Account>;
  /** An agent of the acceptance interface's: its login is `acceptance-agents/<name>`. */
  readonly acceptanceAgent: (name: string) => Promise<Account>;
  /** A repository in `owner`'s account; answers its full name. */
  readonly repo: (
    owner: Account,
    name: string,
    options?: { readonly private?: boolean | undefined },
  ) => Promise<string>;
  /**
   * `permission` on `repo` for `who`, given by `by`. An invitation is accepted by the person it's
   * for, or an agent's owner, who is one of this system's people.
   */
  readonly grant: (
    repo: string,
    by: Account,
    who: string,
    permission: Permission,
  ) => Promise<void>;
  /** Set an account's caps, as the administrator. */
  readonly cap: (login: string, caps: Caps | null) => Promise<void>;
  /** A clone URL with the account's credential. */
  readonly remote: (repo: string, as: Account) => string;
  /**
   * The engine made cold, as a Container is after a deploy or a sleep: a new process on an empty disk
   * (serve-system.ts, SIGUSR2). Resolves once it answers.
   */
  readonly coldEngine: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

/** People a run may sign in, besides the administrator: each takes an identity no one else has. */
const IDENTITIES = Array.from({ length: 200 }, (_, i) => `idp-${String(i)}`);

export async function startSystem(o: {
  /** Where serve's log goes (serve.log). */
  readonly tmp: string;
  readonly port: number;
  /** The acceptance interface's token. */
  readonly token: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly adminLogin?: string | undefined;
}): Promise<System> {
  const base = `http://127.0.0.1:${String(o.port)}`;
  const adminLogin = o.adminLogin ?? "root";
  const code = randomBytes(32).toString("base64url");
  const idp = await claimIdp(base, [adminLogin, ...IDENTITIES]);
  const child = await serve({
    ...o,
    env: { ...o.env, ...idp.env, ADMIN_CLAIM: code },
  });
  const stop = async () => {
    await stopServe(child);
    await idp.close();
  };
  const send = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path} → ${String(r.status)} ${text}`);
    const json: unknown = text === "" ? null : JSON.parse(text);
    return { status: r.status, json };
  };
  const people = new Map<string, Person>();
  let signedIn = 0;
  try {
    const claimed = await claimFirstAdminSession(base, code, adminLogin);
    const admin: Person = { login: adminLogin, ...claimed };
    people.set(adminLogin, admin);
    return {
      base,
      admin,
      async person(login, options = {}) {
        if (options.admin === true)
          await send("POST", "/api/principals", admin.token, {
            name: login,
            kind: "user",
            admin: true,
          });
        else await send("POST", "/api/v3/admin/users", admin.token, { login });
        const link = await send(
          "POST",
          "/api/admin/signin/links",
          admin.session,
          {
            login,
          },
        );
        const p: Person = {
          login,
          ...(await signInByLink(
            base,
            str(obj(link.json)["url"], "the sign-in link"),
            login,
            must(IDENTITIES[signedIn++], "an identity no one has used"),
          )),
        };
        people.set(login, p);
        return p;
      },
      async agentOf(owner, name) {
        const r = await send("POST", "/api/v3/user/agents", owner.token, {
          name,
        });
        return {
          login: `${owner.login}/${name}`,
          token: str(obj(r.json)["token"], "the agent's token"),
        };
      },
      async acceptanceAgent(name) {
        const r = await send("POST", "/acceptance/agents", o.token, { name });
        return {
          login: `acceptance-agents/${name}`,
          token: str(obj(r.json)["token"], "the agent's token"),
        };
      },
      async repo(owner, name, options = {}) {
        const r = await send("POST", "/api/v3/user/repos", owner.token, {
          name,
          private: options.private ?? true,
        });
        return str(obj(r.json)["full_name"], "full_name");
      },
      async grant(repo, by, who, permission) {
        const r = await send(
          "PUT",
          `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(who)}`,
          by.token,
          { permission },
        );
        if (r.status !== 201) return;
        const answers = must(
          people.get(who.split("/")[0] ?? who),
          `${who}'s person, to accept its invitation to ${repo}`,
        );
        await send(
          "PATCH",
          `/api/v3/user/repository_invitations/${String(obj(r.json)["id"])}`,
          answers.session,
        );
      },
      async cap(login, caps) {
        await send(
          "PATCH",
          `/api/v3/admin/users/${encodeURIComponent(login)}/rate_limit`,
          admin.token,
          { rate_limit: caps },
        );
      },
      // Basic's username is never read: the token says who it is. An agent's login has a `/`.
      remote: (repo, as) =>
        `http://${encodeURIComponent(as.login)}:${encodeURIComponent(as.token)}@127.0.0.1:${String(o.port)}/${repo}.git`,
      coldEngine: () => coldEngine(child),
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** serve:system in a process group of its own, once it says ready; its last lines in the error if it exits. */
async function serve(o: {
  readonly tmp: string;
  readonly port: number;
  readonly token: string;
  readonly env: Readonly<Record<string, string>>;
}): Promise<ChildProcess> {
  const log = createWriteStream(join(o.tmp, "serve.log"));
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...o.env,
      PORT: String(o.port),
      ACCEPTANCE_TOKEN: o.token,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  // Whatever ends the run takes the serve with it.
  const onExit = () => {
    signal(child);
  };
  process.on("exit", onExit);
  child.once("exit", () => process.off("exit", onExit));
  let tail = "";
  const keep = (line: string) => {
    log.write(line + "\n");
    tail = (tail + line + "\n").slice(-4000);
  };
  createInterface({ input: child.stderr }).on("line", keep);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal(child);
      reject(new Error(`serve said nothing was ready in 10 minutes:\n${tail}`));
    }, 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      keep(l);
      for (const f of said.get(child) ?? []) f(l);
      if (!l.includes("ready")) return;
      clearTimeout(t);
      resolve();
    });
    child.once("exit", (c) => {
      clearTimeout(t);
      reject(new Error(`serve exited ${String(c)}:\n${tail}`));
    });
  });
  return child;
}

/** Lines serve has printed on stdout, for whoever waits on one. */
const said = new WeakMap<ChildProcess, ((line: string) => void)[]>();

async function coldEngine(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) throw new Error("serve has no pid");
  const waiting = said.get(child) ?? [];
  said.set(child, waiting);
  const restarted = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      reject(new Error("the engine didn't restart cold in 2 minutes"));
    }, 120_000);
    waiting.push((line) => {
      if (!line.includes("engine restarted cold")) return;
      clearTimeout(t);
      resolve();
    });
  });
  // serve's own process only: its group holds the engine and workerd too.
  process.kill(child.pid, "SIGUSR2");
  await restarted;
}

/** TERM to serve's process group, which stops everything it started. */
function signal(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // Already gone.
  }
}

async function stopServe(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  signal(child);
  await exited;
}
