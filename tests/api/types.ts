// The helpers every part of the API tests receives (tests/api/run.ts makes them), and the JSON
// edge: a response's body is `unknown` until a test says which API shape it reads, by naming a
// local interface (`ok<Agent[]>(…)`) or narrowing (`obj`, `arr`, `str`, `num` below).
import type { FakeRunner } from "./fake-runner.ts";

/** A response: its status, body (parsed when it's JSON, else null), text and headers. */
export interface Resp<T = unknown> {
  status: number;
  json: T;
  text: string;
  headers: Headers;
}

export interface CallOpts {
  /** The Authorization header; the acceptance token's by default, "" or null for none. */
  auth?: string | null;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as is (instead of `body`). */
  raw?: RequestInit["body"];
  headers?: Record<string, string>;
}

/** An HTTP call to the host under test. `T` names the body's shape; unknown until a test says. */
export type Call = <T = unknown>(
  method: string,
  path: string,
  opts?: CallOpts,
) => Promise<Resp<T>>;
/** `call`, then its body, or a thrown error for a status of 300 or more. */
export type Ok = <T = unknown>(
  method: string,
  path: string,
  opts?: CallOpts,
) => Promise<T>;

/** A principal made through POST /api/principals (an agent or a person) with its token. */
export interface Principal {
  name: string;
  token: string;
  kind: "agent" | "user";
  admin: boolean;
  id: number;
  type: "User" | "Bot";
  owner: string | null;
  /** A person's session (for what a token may not do, such as answering an invitation). */
  session?: string | undefined;
}

/** A repository's grant: a login (an agent's or a person's), or one limited to refs or paths. */
export type RepoGrant =
  | string
  | {
      readonly name: string;
      readonly refs?: readonly string[] | undefined;
      readonly paths?: readonly string[] | undefined;
    };

/** A repository for mkRepo: who may do what, and which branches are protected. */
export interface RepoSpec {
  readonly admins?: readonly RepoGrant[] | undefined;
  readonly writers?: readonly RepoGrant[] | undefined;
  readonly readers?: readonly RepoGrant[] | undefined;
  /** Branches that change only through a pull request. */
  readonly protected?: readonly string[] | undefined;
}

export interface ShResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Helpers {
  /** The host under test, e.g. http://127.0.0.1:8790. */
  BASE: string;
  PORT: number;
  /** The site administrator's token (on serve:system, the person it claims first). */
  TOKEN: string;
  /** The acceptance interface's token: it opens /acceptance/* and nothing else. */
  ACCEPTANCE_TOKEN: string;
  /** This run's suffix: the shared repository's name, and every principal's. */
  R: string;
  /** This run's scratch directory. */
  tmp: string;
  call: Call;
  ok: Ok;
  check: (name: string, fn: () => unknown) => Promise<void>;
  expect: (c: boolean, msg: string) => asserts c;
  eq: (a: unknown, b: unknown, what: string) => void;
  sh: (cmd: string, args: string[], cwd?: string) => Promise<ShResult>;
  git: (cwd: string, ...args: string[]) => Promise<string>;
  /** Polls `f` until `done` says so (an index catching up), at most `ms` (15 s). */
  until: <T>(
    f: () => Promise<T>,
    done: (v: T) => boolean,
    what?: string,
    ms?: number,
  ) => Promise<T>;
  /** A new principal, `name-R`, lifted past the rate limits. */
  mk: (
    name: string,
    kind?: "agent" | "user",
    admin?: boolean,
  ) => Promise<Principal>;
  /** `acceptance/<name>` with these grants and protected branches; answers its full name. */
  mkRepo: (name: string, spec?: RepoSpec) => Promise<string>;
  bearer: (a: { token: string }) => string;
  basic: (a: { name: string; token: string }) => string;
  /** A git remote URL for `repo` with `a`'s credentials. */
  remote: (repo: string, a: { name: string; token: string }) => string;
  runner: FakeRunner;
}

// ---- narrowing at the JSON edge: each throws, naming what it expected, when the value isn't that ----

export type JsonObject = Record<string, unknown>;

/** `v` as JSON for a failure message (JSON.stringify answers undefined for undefined, which its declared type omits). */
function show(v: unknown): string {
  const json = JSON.stringify(v) as string | undefined;
  return (json ?? String(v)).slice(0, 200);
}

export function obj(v: unknown, what = "value"): JsonObject {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new Error(`${what}: not an object: ${show(v)}`);
  return v as JsonObject;
}
export function arr(v: unknown, what = "value"): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${what}: not an array: ${show(v)}`);
  return v;
}
export function str(v: unknown, what = "value"): string {
  if (typeof v !== "string")
    throw new Error(`${what}: not a string: ${show(v)}`);
  return v;
}
export function num(v: unknown, what = "value"): number {
  if (typeof v !== "number")
    throw new Error(`${what}: not a number: ${show(v)}`);
  return v;
}
/** `v`, which the test needs to be there (a list's first item, a regex capture, a map's entry): missing fails the test. */
export function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what}: missing`);
  return v;
}

/** What collab() leaves for the parts after it (protection, the pulls engine): its repository and principals. */
export interface CollabRepo {
  R: string;
  alice: Principal;
  walt: Principal;
  rita: Principal;
  olga: Principal;
  /** The working clone. */
  work: string;
  /** The repository's admin (it can set protection, which the site administrator can't on acceptance's repositories). */
  keeper: Principal;
  /** `/api/v3/repos/acceptance/<R><path>`. */
  api: (path: string) => string;
  /** The first pull request's number. */
  n1: number;
}
