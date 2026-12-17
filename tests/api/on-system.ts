// The helpers the API's parts receive (types.ts Helpers), on `pnpm serve:system` (system.ts): what
// run.ts and each suite it hands them to use to reach the system as anyone would.
//
// - `TOKEN` is the site administrator's (the person system.ts claims), and `call` sends it by
//   default; a path under /acceptance/ gets the acceptance interface's token instead, which opens
//   nothing else.
// - `mk(name)` is an acceptance agent, `acceptance-agents/<name>-<R>`; `mk(name, "user")` a person,
//   `<name>-<R>`, signed in, with a full token and a session; `admin` makes them a site administrator.
//   Each is lifted past the rate limits (unthrottle.ts). A login in a path is `encodeURIComponent`'d.
// - `mkRepo(name, …)` is `acceptance/<name>`, made by the acceptance interface, with its agents'
//   grants; people, and agents limited to some refs or paths, get theirs from the administrator
//   (PUT /api/admin/repos/:repo/grants/:login, no invitation); `protected` branches take a
//   protection rule. A repository named without an owner is `acceptance/<name>` everywhere here.
import { execFile } from "node:child_process";
import { withAddress } from "./addresses.ts";
import type { FakeRunner } from "./fake-runner.ts";
import type { System } from "./system.ts";
import type {
  Call,
  CallOpts,
  Helpers,
  Ok,
  Principal,
  RepoGrant,
  Resp,
} from "./types.ts";
import { unthrottle } from "./unthrottle.ts";

export const ACCEPTANCE_AGENTS = "acceptance-agents/";
export const ACCEPTANCE_OWNER = "acceptance";

/** `repo` with its owner: `acceptance/<repo>` when it names none. */
export function fullName(repo: string): string {
  return repo.includes("/") ? repo : `${ACCEPTANCE_OWNER}/${repo}`;
}

export function systemHelpers(o: {
  readonly system: System;
  /** The acceptance interface's token. */
  readonly acceptanceToken: string;
  readonly port: number;
  readonly R: string;
  readonly tmp: string;
  readonly runner: FakeRunner;
  readonly check: Helpers["check"];
}): Helpers {
  const { system, R, port } = o;
  const BASE = system.base;
  const TOKEN = system.admin.token;
  const call: Call = async <T>(
    method: string,
    path: string,
    { auth, body, raw, headers = {} }: CallOpts = {},
  ): Promise<Resp<T>> => {
    const a =
      auth === undefined
        ? `Bearer ${path.startsWith("/acceptance/") ? o.acceptanceToken : TOKEN}`
        : auth;
    // Each credential from an address of its own (addresses.ts): a session cookie, else the token.
    const cookie = Object.entries(headers).find(
      ([k]) => k.toLowerCase() === "cookie",
    )?.[1];
    const res = await fetch(BASE + path, {
      method,
      headers: withAddress(
        {
          ...(a !== null && a !== "" ? { authorization: a } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        cookie ?? (a !== null && a !== "" ? a : null),
      ),
      body:
        raw !== undefined
          ? raw
          : body !== undefined
            ? JSON.stringify(body)
            : null,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json: json as T, text, headers: res.headers };
  };
  const ok: Ok = async <T>(method: string, path: string, opts?: CallOpts) => {
    const r = await call<T>(method, path, opts);
    if (r.status >= 300)
      throw new Error(`${method} ${path} → ${r.status} ${r.text}`);
    return r.json;
  };
  const expect: Helpers["expect"] = (c, msg) => {
    if (!c) throw new Error(msg);
  };
  const eq: Helpers["eq"] = (a, b, what) =>
    expect(
      JSON.stringify(a) === JSON.stringify(b),
      `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
    );
  const sh: Helpers["sh"] = (cmd, args, cwd) =>
    new Promise((resolve) =>
      execFile(
        cmd,
        args,
        {
          cwd,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "T",
            GIT_AUTHOR_EMAIL: "t@x",
            GIT_COMMITTER_NAME: "T",
            GIT_COMMITTER_EMAIL: "t@x",
          },
          maxBuffer: 256 * 1024 * 1024,
        },
        (err, stdout, stderr) =>
          resolve({
            code:
              err !== null ? (typeof err.code === "number" ? err.code : 1) : 0,
            stdout,
            stderr,
          }),
      ),
    );
  const git: Helpers["git"] = async (cwd, ...args) => {
    const r = await sh("git", args, cwd);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const until: Helpers["until"] = async (
    f,
    done,
    what = "index",
    ms = 15_000,
  ) => {
    const t = Date.now();
    for (;;) {
      const v = await f();
      if (done(v)) return v;
      if (Date.now() - t > ms)
        throw new Error(
          `${what}: not caught up after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 300)}`,
        );
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const mk: Helpers["mk"] = async (name, kind = "agent", admin = false) => {
    const login = `${name}-${R}`;
    let p: Principal;
    if (kind === "agent") {
      const a = await system.acceptanceAgent(login);
      const me = await ok<{ id: number; type: "User" | "Bot" }>(
        "GET",
        "/api/v3/user",
        {
          auth: `Bearer ${a.token}`,
        },
      );
      p = {
        name: a.login,
        token: a.token,
        kind,
        admin: false,
        id: me.id,
        type: me.type,
        owner: "acceptance-agents",
      };
    } else {
      const person = await system.person(login, { admin });
      const me = await ok<{ id: number; type: "User" | "Bot" }>(
        "GET",
        "/api/v3/user",
        {
          auth: `Bearer ${person.token}`,
        },
      );
      p = {
        name: person.login,
        token: person.token,
        session: person.session,
        kind,
        admin,
        id: me.id,
        type: me.type,
        owner: null,
      };
    }
    await unthrottle(call, p.name);
    return p;
  };
  // An admin on every repository mkRepo makes, for what only a repository's admin sets (protection);
  // the site administrator has no role on acceptance's repositories.
  let keeper: Promise<Principal> | null = null;
  const mkRepo: Helpers["mkRepo"] = async (name, spec = {}) => {
    const k = await (keeper ??= mk("keeper"));
    const roles: [readonly RepoGrant[], "admin" | "write" | "read"][] = [
      [spec.admins ?? [], "admin"],
      [spec.writers ?? [], "write"],
      [spec.readers ?? [], "read"],
    ];
    // Acceptance agents with a whole role go in the interface's lists; everyone else after.
    const lists = {
      admins: [] as string[],
      writers: [] as string[],
      readers: [] as string[],
    };
    const later: {
      name: string;
      role: string;
      refs?: readonly string[];
      paths?: readonly string[];
    }[] = [];
    lists.admins.push(k.name.slice(ACCEPTANCE_AGENTS.length));
    for (const [grants, role] of roles)
      for (const g of grants) {
        const n = typeof g === "string" ? g : g.name;
        const whole =
          typeof g === "string" ||
          (g.refs === undefined && g.paths === undefined);
        if (whole && n.startsWith(ACCEPTANCE_AGENTS))
          lists[
            role === "admin"
              ? "admins"
              : role === "write"
                ? "writers"
                : "readers"
          ].push(n.slice(ACCEPTANCE_AGENTS.length));
        else
          later.push({
            name: n,
            role,
            ...(typeof g !== "string" && g.refs !== undefined
              ? { refs: g.refs }
              : {}),
            ...(typeof g !== "string" && g.paths !== undefined
              ? { paths: g.paths }
              : {}),
          });
      }
    await ok("POST", "/acceptance/repos", { body: { name, ...lists } });
    const full = fullName(name);
    for (const g of later)
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(full)}/grants/${encodeURIComponent(g.name)}`,
        { body: { role: g.role, refs: g.refs, paths: g.paths } },
      );
    for (const branch of spec.protected ?? [])
      await ok(
        "PUT",
        `/api/v3/repos/${full}/branches/${encodeURIComponent(branch)}/protection`,
        {
          auth: `Bearer ${k.token}`,
          body: {
            required_status_checks: null,
            enforce_admins: true,
            required_pull_request_reviews: {
              required_approving_review_count: 0,
            },
            restrictions: null,
          },
        },
      );
    return full;
  };
  return {
    BASE,
    PORT: port,
    TOKEN,
    ACCEPTANCE_TOKEN: o.acceptanceToken,
    R,
    tmp: o.tmp,
    call,
    ok,
    check: o.check,
    expect,
    eq,
    sh,
    git,
    until,
    mk,
    mkRepo,
    bearer: (a) => `Bearer ${a.token}`,
    // Basic's username is never read: the token says who it is.
    basic: (a) => `Basic ${btoa(`${encodeURIComponent(a.name)}:${a.token}`)}`,
    remote: (repo, a) =>
      `http://${encodeURIComponent(a.name)}:${encodeURIComponent(a.token)}@127.0.0.1:${String(port)}/${fullName(repo)}.git`,
    runner: o.runner,
  };
}
