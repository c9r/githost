#!/usr/bin/env node
// `pnpm backup`: export, restore and back up githost repositories (docs/selfhost/backup.md).
//
//   GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup <command> …
//
//   export  <owner/name> <dir>      one repository into <dir> (made, or emptied first)
//   restore <dir> <owner/name>      an export into a new, empty repository (made if missing)
//   backup  <dir>                   every repository the token can administer, one after another,
//                                   each into <dir>/<owner>/<name> (replaced only once complete)
//                                   (with an administrator's token, the accounts first, into
//                                   <dir>/accounts.jsonl)
//   restore-all <dir> [--only <login|owner/name>,…]
//                                   a whole backup onto an instance: accounts, repositories, grants;
//                                   with --only, just those accounts (with their agents and an
//                                   organization's members) and repositories (with their owners),
//                                   and the repositories those accounts own
//   accounts <file>                 the instance's accounts only (an administrator's token)
//   verify  <dir>                   check an export's files against its contents.json
//   pitr <repo|account> <name> --at <ISO time> | --bookmark <b>
//                                   point-in-time recovery of one Durable Object (Cloudflare keeps
//                                   30 days); prints the bookmark that undoes it. The directory is
//                                   D1: `wrangler d1 time-travel restore` recovers it.
//
// Every step is one bounded request (the charter's rule: no request's work grows with the data),
// so a large repository is many small requests, never one large one. Node built-ins only.
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  download as downloadCopy,
  pool,
  targetFromEnv,
  upload as uploadCopy,
  type Target,
} from "./backup-upload.ts";
import {
  backupProjects,
  peopleOf,
  projectDir,
  restoreProject,
} from "./backup-projects.ts";
import { env } from "./env.ts";

/** What a request takes besides its method and path: a JSON body or a raw one, headers, the statuses that are fine. */
export interface ReqOptions {
  body?: unknown;
  raw?: Buffer;
  headers?: Record<string, string>;
  ok?: number[];
  /**
   * A POST that does the same thing when sent twice: sent again as a GET is when its answer is lost,
   * and when the server fails (500), since what it had done by then stands and the rest is done again.
   */
  again?: boolean;
}
export interface Client {
  base: string;
  req: (method: string, path: string, opts?: ReqOptions) => Promise<Response>;
  json: <T = unknown>(
    method: string,
    path: string,
    opts?: ReqOptions,
  ) => Promise<T>;
}
/** One object of an export, as contents.json lists it. */
export interface ObjectEntry {
  path: string;
  size: number;
  sha256: string;
}
/** An export's contents.json. */
export interface Contents {
  tables: Record<string, { rows: number; sha256: string }>;
  objects: ObjectEntry[];
  /** Packs that came as the server has them and fail git's own checksum: damaged before the backup. */
  damaged?: string[];
  gone?: string[];
  /** grants.json's sha256: the repository's direct grants and team grants, by login and slug. */
  grants?: { sha256: string };
  /** keys.json's sha256 and how many of each it holds: the repository's saved keys (program#364). */
  keys?: { sha256: string; keys: number; users: number; used: number };
  complete?: boolean;
  seconds?: number;
}
/** An export's manifest.json (the fields read here). */
interface Manifest {
  id: string;
  /** The repository as the export's githost had it. */
  repo: { visibility: string };
  /** Each pack's key and its length, which its download must come to. */
  packs: { key: string; bytes: number }[];
  /** `unknown`: githost didn't know the table; its rows are in the copy, and a restore leaves them there. */
  tables: {
    name: string;
    columns: string[];
    rows: number;
    unknown?: true;
    /** Id columns githost expects and the table lacks: ids it holds under other names won't be mapped. */
    missing_ids?: string[];
  }[];
  prefixes: unknown[];
  /** Tables the export left out because githost doesn't know them, each with its rows. */
  unlisted?: Record<string, number>;
}
/** An account as the accounts file holds it (GET /api/admin/accounts/:name, plus what exportAccounts adds). */
interface Member {
  login: string;
  role?: string;
}
interface Team {
  slug: string;
  name: string;
  members: string[];
  /** Of `members`, the team's maintainers. A backup from before team roles has none: each restores a member. */
  maintainers?: string[];
}
interface Account {
  login: string;
  type: string;
  name?: string;
  bio?: string;
  baseRole?: string;
  siteAdmin?: boolean;
  owner?: string | null;
  creator?: string | null;
  grant?: unknown;
  /** The ceiling a person chose for an agent (#105): {by: login, or null for one gone since; at: ISO; grant}, in the grant's names. */
  chosen?: unknown;
  plan?: { plan: string } | null;
  members?: Member[];
  teams?: Team[];
  rateLimit?: unknown;
  identities?: { provider: string }[];
  revoked?: boolean;
  /**
   * A person's or organization's agents holding "all of" its repositories, as each holds it now: giverRoot
   * the first agent of the agent's own tree that gave it, or null. A backup from before it has none.
   */
  agentsAll?: AllOf[];
}
/** "All of <owner>'s repositories", as an owner's account line holds it. */
interface AllOf {
  login: string;
  role: string;
  giverRoot: string | null;
}
interface Signin {
  name: string;
  join: unknown;
  domains: unknown;
  verifiedEmail: unknown;
  invites?: { email: string }[];
}
/** A step of a restore that failed, by account. */
export interface AccountFailure {
  login: string;
  step: string;
  error: string;
}
/** A failure as backup.json and restoreAll report it. */
export interface Failure {
  error: string;
  accounts?: boolean;
  repo?: string;
  /** A Project, as `owner/number`. */
  project?: string;
  account?: string;
  step?: string;
  grant?: string;
  team?: string;
  /** An agent shut out of the repository that couldn't be shut out again. */
  shutOut?: string;
}
/** An agent's grant to give back once its repositories are restored. */
export interface AgentGrant {
  login: string;
  grant: unknown;
  /** The choice a person made of it, as exported (null or absent: none), put back with its grant. */
  chosen?: unknown;
}
export interface AccountsRestored {
  made: string[];
  existing: string[];
  /** The acceptance interface's own accounts, left out: the interface makes them (INTERFACE_OWN). */
  leftOut: string[];
  failed: AccountFailure[];
  grants: AgentGrant[];
  /** Each made owner's agents' "all of" rows, given back once the agents' repositories are. */
  agentsAll: (AllOf & { owner: string })[];
}

/**
 * Repository names that mustn't reach a published log, each with what stands in for it. A
 * Container's output is Cloudflare's logs whatever the logging setting says, so the scheduled run
 * treats its log as published: a private repository's name is its owner's
 * business. Its lines carry counts and stand-ins; the names stay in backup.json, in the bucket.
 */
const unnamed = new Map<string, string>();
let published = false;

/** From here on this process's log is published: repository names are replaced as they're met. */
export function logPublished(): void {
  published = true;
}

/**
 * `s` as a published log may have it: every repository name met so far (and its URL form) replaced by
 * its stand-in, an account's or a team's in a request's path by `*`, and an answer's text, which may
 * name anyone, cut to its status. The report has them whole.
 */
export function redact(s: string): string {
  let out = s
    .replace(/(\/(?:accounts|orgs|teams|users)\/)[^/?\s]+/g, "$1*")
    .replace(/(→ \d{3})\b[\s\S]*/, "$1");
  for (const [name, as] of unnamed)
    out = out.replaceAll(encodeURIComponent(name), as).replaceAll(name, as);
  return out;
}

const log = (s: string) =>
  process.stderr.write(`${published ? redact(s) : s}\n`);
const die: (s: string) => never = (s) => {
  log(`backup: ${s}`);
  process.exit(1);
};

/**
 * How long a request may go without an answer (its status and headers): a minute, plus its body's
 * time at 64 KiB/s. Without a limit, one stalled upload hangs a restore for good and nothing says so.
 */
export const answerWithin = (bytes: number): number =>
  60_000 + Math.ceil(bytes / 65_536) * 1000;

/** Methods that do the same thing when sent twice, so a request that never answered can be sent again. */
const SAFE_AGAIN = new Set(["GET", "HEAD", "PUT", "DELETE"]);

/** Statuses from in front of githost, not its own: what it was asked never reached it, or its answer was lost. */
const LOST_AT_EDGE = new Set([502, 504, 520, 521, 522, 523, 524]);

/**
 * How many times a body that's cut off partway, or comes short, is asked for. A deploy restarts the
 * objects that were sending it, and a run takes an hour: without this, one such moment failed the
 * repository being read and, with it, the run.
 */
const BODY_TRIES = 4;
const bodyWait = (attempt: number): Promise<void> =>
  new Promise((d) => setTimeout(d, 250 * 2 ** attempt));

/**
 * The response, with a body that fails rather than hangs when no bytes come for `ms`: a big
 * object's download reads its body long after the answer, and can stall there too. The caller
 * that reads it sees the abort as an error, and a backup says what it didn't get.
 */
function quiet(r: Response, stop: AbortController, ms: number): Response {
  if (r.body === null) return r;
  let timer = setTimeout(() => stop.abort(), ms);
  // A body nobody reads mustn't keep the process alive.
  timer.unref();
  const body = r.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), ms);
        timer.unref();
        out.enqueue(chunk);
      },
      flush() {
        clearTimeout(timer);
      },
    }),
  );
  return new Response(body, {
    status: r.status,
    statusText: r.statusText,
    headers: r.headers,
  });
}

/**
 * An error and the causes under it, each with its code: undici's bare "fetch failed" says what failed
 * only in its cause (ECONNRESET, UND_ERR_SOCKET, a refused connection), which a printed message drops.
 */
export function told(e: unknown): string {
  const parts: string[] = [];
  for (
    let at: unknown = e, n = 0;
    at !== undefined && at !== null && n < 5;
    n++
  ) {
    if (at instanceof Error) {
      const code: unknown = Reflect.get(at, "code");
      const said =
        (typeof code === "string" ? `${code} ` : "") +
        `${at.name}: ${at.message}`;
      // fetchSaying's message holds its causes already: each is said once.
      if (!parts.some((p) => p.includes(said))) parts.push(said);
      at = at.cause;
    } else {
      parts.push(typeof at === "string" ? at : JSON.stringify(at));
      break;
    }
  }
  return parts.join(" <- ");
}

/**
 * fetch, whose failure to get an answer names the request, how long it waited, and why
 * (gate run 982: "TypeError: fetch failed", and nothing more, from two suites at once).
 */
export async function fetchSaying(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const t0 = Date.now();
  try {
    return await fetch(url, init);
  } catch (e) {
    throw new Error(
      `${init.method ?? "GET"} ${url}: no answer after ${String(Date.now() - t0)} ms: ${told(e)}`,
      { cause: e },
    );
  }
}

export function client(
  base: string,
  token: string,
  within: (bytes: number) => number = answerWithin,
  /**
   * At most this many requests begun a second, tries included; none when undefined. What the
   * server counts against a credential is requests begun, so this, not how many are in flight, is
   * what keeps a run that works several at a time inside its limit (BACKUP_PER_SECOND).
   */
  perSecond?: number,
): Client {
  base = base.replace(/\/+$/, "");
  let nextStart = 0;
  async function paced(): Promise<void> {
    if (perSecond === undefined) return;
    const now = Date.now();
    const at = Math.max(now, nextStart);
    nextStart = at + 1000 / perSecond;
    if (at > now) await new Promise((d) => setTimeout(d, at - now));
  }
  async function req(
    method: string,
    path: string,
    { body, raw, headers = {}, ok = [200, 201, 204], again }: ReqOptions = {},
  ): Promise<Response> {
    const safe = again === true || SAFE_AGAIN.has(method);
    for (let attempt = 0; ; attempt++) {
      await paced();
      const limit = within(raw?.length ?? 0);
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), limit);
      let r: Response;
      try {
        r = await fetchSaying(base + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            ...headers,
          },
          body: raw ?? (body === undefined ? null : JSON.stringify(body)),
          ...(raw !== undefined ? { duplex: "half" } : {}),
          signal: stop.signal,
        });
      } catch (error) {
        // No answer in time, or the connection failed: again, a few times, where sending twice is safe.
        if (safe && attempt < 5) {
          log(
            `${method} ${path}: ${stop.signal.aborted ? `no answer in ${limit / 1000} s` : told(error)}; trying again`,
          );
          await new Promise((d) => setTimeout(d, 1000 * 2 ** attempt));
          continue;
        }
        throw error;
      } finally {
        // The answer came, or didn't: from here its body has a limit of its own (quiet).
        clearTimeout(timer);
      }
      // Busy (503, 429): wait as told and try again, a few times. A raw body is a Buffer, so an
      // upload can be sent again as it is.
      if ((r.status === 503 || r.status === 429) && attempt < 5) {
        await r.arrayBuffer();
        await new Promise((d) =>
          setTimeout(
            d,
            1000 * Number(r.headers.get("retry-after") ?? 2 ** attempt),
          ),
        );
        continue;
      }
      if (
        (LOST_AT_EDGE.has(r.status) || (again === true && r.status === 500)) &&
        !ok.includes(r.status) &&
        safe &&
        attempt < 5
      ) {
        await r.arrayBuffer();
        log(`${method} ${path}: ${String(r.status)}; trying again`);
        await new Promise((d) => setTimeout(d, 1000 * 2 ** attempt));
        continue;
      }
      if (!ok.includes(r.status)) {
        const t = await r.text();
        throw new StatusError(
          r.status,
          `${method} ${path} → ${r.status} ${t.slice(0, 500)}`,
        );
      }
      return quiet(r, stop, within(0));
    }
  }
  const json = async <T = unknown>(
    method: string,
    path: string,
    opts?: ReqOptions,
  ): Promise<T> => {
    // The body is held to the digest api sends with an export's pages (RFC 9530 Content-Digest), and a
    // read that doesn't match is fetched once more: r112's commit_pushes page arrived its full length
    // and not JSON (2026-12-17), and nothing told whether the bytes changed on the way or were made so.
    // Logged as counts only: the digests' starts, the lengths, and where the two answers first differ.
    let wrong: Buffer | undefined;
    for (let cut = 0; ;) {
      const r = await req(method, path, opts);
      if (r.status === 204) return null as T;
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await r.arrayBuffer());
      } catch (e) {
        // Cut off partway (a deploy restarts what was sending it): read again, where that's safe.
        if ((method !== "GET" && opts?.again !== true) || ++cut >= BODY_TRIES)
          throw e;
        log(`${method} ${path}: cut off: ${told(e)}; trying again`);
        await bodyWait(cut);
        continue;
      }
      const how = `${method} ${path} → ${String(r.status)}, ${String(bytes.length)} bytes (content-length ${r.headers.get("content-length") ?? "unset"}, content-encoding ${r.headers.get("content-encoding") ?? "none"})`;
      const sent = /sha-256=:([A-Za-z0-9+/=]+):/.exec(
        r.headers.get("content-digest") ?? "",
      )?.[1];
      const got = createHash("sha256").update(bytes).digest("base64");
      if (sent !== undefined && got !== sent) {
        // The engine's egress states what reached it from api (backup-egress.ts EGRESS_DIGEST): equal to
        // what api sent, the change came after it, on the way to this Container; unequal, before it.
        const relayed = /sha-256=:([A-Za-z0-9+/=]+):/.exec(
          r.headers.get("x-egress-digest") ?? "",
        )?.[1];
        const hop =
          relayed === undefined
            ? "the egress stated none"
            : relayed === sent
              ? "the egress got what api sent, so it changed after the egress"
              : `the egress got ${relayed.slice(0, 12)}…, so it changed before the egress`;
        const said = `${how}: digest ${sent.slice(0, 12)}… sent, ${got.slice(0, 12)}… arrived; ${shapeOf(bytes)}; ${hop}`;
        // A read only: a start or a delete isn't asked twice (exportRepo starts an export once more).
        if (wrong !== undefined || method !== "GET")
          throw new DigestMismatch(said, bytes);
        log(`${said}; fetching it again`);
        wrong = bytes;
        continue;
      }
      if (wrong !== undefined) {
        let at = 0;
        while (
          at < wrong.length &&
          at < bytes.length &&
          wrong[at] === bytes[at]
        )
          at++;
        log(
          `${how}: the second answer matched its digest; the first differed from it at byte ${String(at)} of ${String(bytes.length)}, its length ${String(wrong.length)}`,
        );
      }
      const text = bytes.toString("utf8");
      try {
        return JSON.parse(text) as T;
      } catch (e) {
        // A body that isn't JSON says which call answered it, and how: on 2026-12-17 one arrived
        // missing its start, and the error alone named none of this.
        // V8's message quotes the page around where it failed, and a page's text isn't the log's: only
        // the error's name and where it was, if V8 says.
        const error = e instanceof Error ? e : new Error(String(e));
        const at = /\bposition (\d+)/.exec(error.message)?.[1];
        throw new Error(
          `${how}, digest ${sent === undefined ? "not sent" : "matched"}: ${error.name}${at === undefined ? "" : ` at position ${at}`}`,
        );
      }
    }
  };
  return { base, req, json };
}

/** An answer outside what the call takes, with its status, so a caller can tell a 404 from the rest. */
export class StatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "StatusError";
    this.status = status;
  }
}

/**
 * A repository the run listed that was gone by the time its export started: its export's start
 * answered 404. Counted apart from the failures, named in the report, and out of the run's N of M
 * (selfhost-lead: "1 deleted during the run", githost/scratch-size-bar at 11:59 on 2026-12-17).
 */
export class RepoGone extends Error {
  /** The 404's own message, which is the failure if the repository turns out to be listed still. */
  readonly answer: string;
  constructor(full: string, answer: string) {
    super(`${full}: deleted during the run`);
    this.name = "RepoGone";
    this.answer = answer;
  }
}

/** A body that didn't match the digest it was sent with, kept so its caller can read what's left of it. */
export class DigestMismatch extends Error {
  readonly bytes: Buffer;
  constructor(message: string, bytes: Buffer) {
    super(message);
    this.name = "DigestMismatch";
    this.bytes = bytes;
  }
}

/**
 * The offset of the first byte that doesn't start a well-formed UTF-8 sequence, or -1: its lead, the second byte's
 * tighter range where Unicode sets one (no overlongs, no surrogates, nothing past U+10FFFF), and continuations.
 */
export function firstInvalidUtf8(b: Uint8Array): number {
  let i = 0;
  while (i < b.length) {
    const c = b[i] ?? 0;
    if (c < 0x80) {
      i++;
      continue;
    }
    const n =
      c >= 0xc2 && c <= 0xdf
        ? 1
        : c >= 0xe0 && c <= 0xef
          ? 2
          : c >= 0xf0 && c <= 0xf4
            ? 3
            : -1;
    if (n < 0 || i + n >= b.length) return i;
    const second = b[i + 1] ?? 0;
    const [lo, hi] =
      c === 0xe0
        ? [0xa0, 0xbf]
        : c === 0xed
          ? [0x80, 0x9f]
          : c === 0xf0
            ? [0x90, 0xbf]
            : c === 0xf4
              ? [0x80, 0x8f]
              : [0x80, 0xbf];
    if (second < lo || second > hi) return i;
    for (let k = 2; k <= n; k++)
      if (((b[i + k] ?? 0) & 0xc0) !== 0x80) return i;
    i += n + 1;
  }
  return -1;
}

/**
 * What a body that missed its digest looks like, as counts only (selfhost-lead and port-backup-auth,
 * 2026-12-17): whether it parses, and where V8 stopped if not (a broken start says a hop cut or prefixed
 * it; a body that parses says it was made differently); the first NUL; the first byte that isn't UTF-8.
 */
export function shapeOf(bytes: Buffer): string {
  let parse = "parses";
  try {
    JSON.parse(bytes.toString("utf8"));
  } catch (e) {
    const at = /\bposition (\d+)/.exec(
      e instanceof Error ? e.message : "",
    )?.[1];
    parse = `doesn't parse${at === undefined ? "" : ` (stops at char ${at})`}`;
  }
  const nul = bytes.indexOf(0);
  const bad = firstInvalidUtf8(bytes);
  return `${parse}, first NUL ${nul < 0 ? "none" : `at byte ${String(nul)}`}, first invalid UTF-8 ${bad < 0 ? "none" : `at byte ${String(bad)}`}`;
}

const repoPath = (full: string) => `/api/repos/${encodeURIComponent(full)}`;

/**
 * How often an export's manifest is read while its objects download. The server keeps a snapshot
 * (and the packs it pins) for 30 minutes after its last read (docs/selfhost/backup.md), and one big
 * pack can take longer than that to come down; a pack collected under a download cuts it short.
 */
const HOLD_EVERY_MS = 10 * 60_000;

/** How often a repository's download says how far it has come: a long silence reads as stuck. */
const PROGRESS_EVERY_MS = 60_000;

/**
 * How fast a backup works. Almost all of it is small requests, each a round trip of about 230 ms
 * through a Container's egress (the 2026-12-17 upload's measure), so one after another a backup of
 * 89 repositories took 55 minutes. So repositories go REPO_WIDTH at once, and each one's packs,
 * tables and objects EXPORT_WIDTH at a time: at most REPO_WIDTH × EXPORT_WIDTH in flight. What bounds
 * it is the server's limit on requests begun (500 each 10 s for a credential, and for a scheduled
 * backup's own key), so the client begins at most PER_SECOND a second, under it, whatever is in
 * flight; BACKUP_PER_SECOND moves it.
 */
const REPO_WIDTH = 4;
const EXPORT_WIDTH = 6;
export const PER_SECOND = Number(env("BACKUP_PER_SECOND") ?? 40);

/**
 * The exports this process holds open, by id, each with how to drop it. A signal (a Container
 * stopped, a run timed out, Ctrl-C) ends Node without running exportRepo's `finally`, and an export
 * left open keeps its snapshot's triggers on the repository: on 2026-12-16 one left open by a run
 * that died mid-download made every write to githost/program fail once a deploy added a column
 * (program projects/selfhost/notebooks/restore-plan.md). So a signal drops them first. A SIGKILL
 * can't be caught: the server's lease on a snapshot is the guard for that.
 */
const openExports = new Map<string, () => Promise<unknown>>();

/** The signals dropExportsOnSignal answers, with the exit code each would have given. */
const SIGNALS = [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const;

/**
 * Drop every export this process holds open, waiting at most `ms` for the server. For whatever ends
 * a run with process.exit rather than by returning: exportRepo's `finally` doesn't run then.
 */
export async function dropOpenExports(ms = 20_000): Promise<void> {
  if (openExports.size === 0) return;
  log(`dropping ${openExports.size} open export(s) first`);
  await Promise.race([
    Promise.allSettled([...openExports.values()].map((drop) => drop())),
    new Promise<void>((done) => setTimeout(done, ms).unref()),
  ]);
}

/**
 * On SIGTERM, SIGINT or SIGHUP: drop every export this process holds open (dropOpenExports), then
 * exit with the signal's code. Install it once, where a run starts.
 */
export function dropExportsOnSignal(ms = 20_000): void {
  let dropping = false;
  for (const [signal, code] of SIGNALS)
    process.on(signal, () => {
      if (dropping) return;
      dropping = true;
      log(`${signal}`);
      void dropOpenExports(ms).finally(() => process.exit(code));
    });
}

/** `owner/name` split; a bare name is the acceptance organization's, as main's POST /api/repos defaulted it. */
function ownerAndName(full: string): { owner: string; name: string } {
  const [owner = "", name = ""] = full.includes("/")
    ? full.split("/")
    : ["acceptance", full];
  if (owner === "" || name === "")
    throw new Error(`${full}: a repository is named owner/name`);
  return { owner, name };
}

/** Whether the export in `dir` is a repository's wiki: by its own row (`wiki_of`), never by its name. */
function isWikiExport(dir: string): boolean {
  const file = join(dir, "tables", "repo.jsonl");
  if (!existsSync(file)) return false;
  const [head, row] = readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (head === undefined || row === undefined) return false;
  const { columns } = JSON.parse(head) as { columns: string[] };
  const at = columns.indexOf("wiki_of");
  return at !== -1 && ((JSON.parse(row) as unknown[])[at] ?? null) !== null;
}

/** GitHub's REST path of a repository. */
const v3Path = ({ owner, name }: { owner: string; name: string }) =>
  `/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

/**
 * A repository's grants as grants.json holds them. They're the owner's Tenant's, not the
 * repository's own tables, so the snapshot doesn't carry them: they're read by login and slug.
 */
export interface Grants {
  collaborators: {
    login: string;
    role: string;
    refs: string[] | null;
    paths: string[] | null;
    /**
     * An agent's row an agent of its own tree gave: that tree's first agent, so the agent still counts
     * as its maker in a required review. Null for one a person gave; absent in a backup from before it
     * was carried, which restores as a person's.
     */
    giverRoot?: string | null;
  }[];
  teams: { slug: string; role: string }[];
  /** Agents kept out of it though their maker is in; absent in a backup from before they were. */
  shutOut?: string[];
}

/**
 * The repository's direct grants (people and agents), its teams' and who is shut out, as they stand, from the export's
 * own reads: a site administrator holds no role on the repository, so the ordinary lists answer 404.
 */
async function exportGrants(
  c: Client,
  api: string,
  id: string,
): Promise<Grants> {
  const grants: Grants = { collaborators: [], teams: [] };
  const at = `${api}/export/${id}`;
  for (let after: number | null = 0; after !== null;) {
    const page: Pick<Grants, "collaborators"> & {
      unnamed: number[];
      next: number | null;
    } = await c.json("GET", `${at}/collaborators?after=${after}`);
    grants.collaborators.push(...page.collaborators);
    for (const account of page.unnamed)
      log(
        `backup: ${api}: a grant to account ${account}, which has no name here, isn't in the backup`,
      );
    after = page.next;
  }
  for (let after: number | null = 0; after !== null;) {
    const page: Pick<Grants, "teams"> & { next: number | null } = await c.json(
      "GET",
      `${at}/teams?after=${after}`,
    );
    grants.teams.push(...page.teams);
    after = page.next;
  }
  const shutOut: string[] = [];
  for (let after: number | null = 0; after !== null;) {
    const page: { agents: string[]; unnamed: number[]; next: number | null } =
      await c.json("GET", `${at}/shut-out?after=${after}`);
    shutOut.push(...page.agents);
    for (const account of page.unnamed)
      log(
        `backup: ${api}: agent ${account}, shut out of it, has no name here, so it isn't in the backup`,
      );
    after = page.next;
  }
  grants.shutOut = shutOut;
  return grants;
}

/**
 * The repository's saved keys as keys.json holds them (program#364): each key with its box still sealed to
 * the instance's engine, so nothing here, and nobody who reads the backup, can open one. A box opens only on
 * an instance with the same KEYS_PRIVATE_KEYS, and only in the repository restored from this export under
 * its own owner. Accounts and agents are by login; `users` are the givings to agents, `used` the record of use.
 */
interface SavedKeys {
  keys: unknown[];
  users: unknown[];
  used: unknown[];
  /** Its Codespaces secrets, sealed as the keys are. Absent from a backup taken before they were carried. */
  secrets?: unknown[];
}

/** Keys are rows of at most this many a page, as the export pages them. */
const KEYS_PAGE = 500;
/** Its Codespaces secrets are pages of at most this many: one can hold 48 KB. */
const SECRETS_PAGE = 40;

async function exportKeys(
  c: Client,
  api: string,
  id: string,
): Promise<SavedKeys> {
  const at = `${api}/export/${id}/keys`;
  const { keys } = await c.json<{ keys: unknown[] }>("GET", `${at}/keys`);
  const pages = async (
    part: "users" | "used" | "secrets",
  ): Promise<unknown[]> => {
    const rows: unknown[] = [];
    for (let after: string | null = ""; after !== null;) {
      const page: { rows: unknown[]; next: string | null } = await c.json(
        "GET",
        `${at}/${part}?after=${encodeURIComponent(after)}`,
      );
      rows.push(...page.rows);
      after = page.next;
    }
    return rows;
  };
  return {
    keys,
    users: await pages("users"),
    used: await pages("used"),
    secrets: await pages("secrets"),
  };
}

/**
 * Restore keys.json into the repository being restored, before the commit. Refused when the repository's
 * owner isn't the export's (a key's box opens only there) or it has keys of its own: said, and the rest of
 * the restore goes on, its keys to be saved again by their owner. Givings to agents this instance has no
 * account of that login for are dropped and said.
 */
async function restoreKeys(
  c: Client,
  api: string,
  id: string,
  dir: string,
): Promise<void> {
  const saved = JSON.parse(
    readFileSync(join(dir, "keys.json"), "utf8"),
  ) as SavedKeys;
  const send = async (part: keyof SavedKeys, rows: unknown[]) => {
    const res = await c.req("POST", `${api}/restore/${id}/keys/${part}`, {
      body: { rows },
      // 403: a repository administrator's own restore brings no Codespaces secrets.
      ok: part === "secrets" ? [200, 403, 409] : [200, 409],
    });
    const answer = (await res.json()) as {
      message?: string;
      skipped?: number;
      dropped?: string[];
    };
    if (res.status !== 200) {
      log(
        `restore: ${api}: its saved ${part} aren't restored: ${answer.message ?? ""}`,
      );
      return false;
    }
    for (const agent of answer.dropped ?? [])
      log(
        `restore: ${api}: a key given to ${agent}, which has no account here, isn't given to anyone`,
      );
    if ((answer.skipped ?? 0) > 0)
      log(
        `restore: ${api}: ${String(answer.skipped)} of its ${part} weren't restored (restored before and not set again since, or given to someone not here)`,
      );
    return true;
  };
  const secrets = saved.secrets ?? [];
  for (let i = 0; i < secrets.length; i += SECRETS_PAGE)
    if (!(await send("secrets", secrets.slice(i, i + SECRETS_PAGE)))) break;
  if (saved.keys.length === 0) return;
  if (!(await send("keys", saved.keys))) return;
  for (const part of ["users", "used"] as const)
    for (let i = 0; i < saved[part].length; i += KEYS_PAGE)
      await send(part, saved[part].slice(i, i + KEYS_PAGE));
}

/**
 * Where an object of the export lies in the directory: its path without the storage key, one
 * directory per segment and the object a file named "@" and its last segment. Storage allows a key
 * that is a prefix of another (a CI job's whole log `…/logs/1` beside its live parts
 * `…/logs/1/parts/0`), so an object can't simply be a file where another key needs a directory.
 * Each segment is percent-encoded, which escapes "@", so no directory starts with "@" and no two
 * keys share a file; a segment that would be "", "." or ".." is "%" and it, which encoding never
 * makes, so no key reaches outside objects/. Restore and verify find each file the same way, from
 * the key contents.json lists.
 */
export function localPath(key: string): string {
  const segments = key
    .replace("{key}/", "")
    .split("/")
    .map((s) =>
      s === "" || s === "." || s === ".." ? "%" + s : encodeURIComponent(s),
    );
  const last = segments.pop() ?? "%";
  return join("objects", ...segments, "@" + last);
}

async function sha256File(file: string) {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/**
 * Export one repository into `dir`. Returns its contents (also written to contents.json).
 * `previous`, an earlier whole export of the same repository, lends the packs it holds: a pack's key
 * is its own (a time and a UUID) and a pack never changes, so a repeat backup fetches only new ones.
 */
export async function exportRepo(
  c: Client,
  full: string,
  dir: string,
  previous?: string,
): Promise<Contents> {
  const t0 = Date.now();
  rmSync(dir, { recursive: true, force: true });
  const held = previous === undefined ? undefined : heldPacks(previous);
  mkdirSync(join(dir, "tables"), { recursive: true });
  // As restoreRepo: a bare name is the acceptance organization's.
  const { owner, name } = ownerAndName(full);
  const api = repoPath(owner + "/" + name);
  const m = await startExport(c, api, full);
  const drop = () =>
    c.req("DELETE", `${api}/export/${m.id}`, { ok: [204, 404] });
  openExports.set(m.id, drop);
  const hold = setInterval(() => {
    void c
      .req("GET", `${api}/export/${m.id}`)
      .then((r) => r.arrayBuffer())
      .catch((e: unknown) =>
        log(`export ${m.id}: the hold's manifest read failed: ${String(e)}`),
      );
  }, HOLD_EVERY_MS);
  hold.unref();
  // Counts only: the name is the run's stand-in when the log is published (redact).
  const packBytes = m.packs.reduce((a, p) => a + p.bytes, 0);
  const progress = { bytes: 0, objects: 0 };
  const mib = (n: number) => (n / 2 ** 20).toFixed(0);
  const told = setInterval(() => {
    log(
      `${full}: ${mib(progress.bytes)} MiB of ${mib(packBytes)} MiB of packs come, ${String(progress.objects)} objects, ${((Date.now() - t0) / 1000).toFixed(0)} s`,
    );
  }, PROGRESS_EVERY_MS);
  told.unref();
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
  const count = (t: string, n: number) => `${t} (${String(n)} rows)`;
  const unknown = m.tables.filter((t) => t.unknown === true);
  if (unknown.length > 0)
    log(
      `${full}: copied, though githost doesn't know them and a restore won't put them back: ${unknown.map((t) => count(t.name, t.rows)).join(", ")}`,
    );
  const short = m.tables.filter((t) => (t.missing_ids ?? []).length > 0);
  if (short.length > 0)
    log(
      `${full}: tables without id columns githost expects, so a restore won't map those ids: ${short.map((t) => `${t.name} (${(t.missing_ids ?? []).join(", ")})`).join(", ")}`,
    );
  const unlisted = Object.entries(m.unlisted ?? {});
  if (unlisted.length > 0)
    log(
      `${full}: not complete: left out tables githost doesn't know: ${unlisted.map(([t, n]) => count(t, n)).join(", ")}`,
    );
  const contents: Contents = { tables: {}, objects: [] };
  try {
    // Packs first: a repack after the snapshot deletes the old packs 15 minutes later. Each part
    // goes EXPORT_WIDTH at a time, and lands in contents.json in the manifest's order.
    const packs: ObjectEntry[] = [];
    const damaged: (string | undefined)[] = [];
    await pool([...m.packs.keys()], EXPORT_WIDTH, async (at) => {
      const p = m.packs[at]!;
      const path = `packs/${p.key}`;
      const lent = await reuse(held?.get(path), p.bytes, dir);
      if (lent !== null) {
        progress.bytes += lent.size;
        progress.objects++;
        packs[at] = lent;
        return;
      }
      let sum = new PackSum();
      packs[at] = (await download(
        c,
        api,
        m.id,
        path,
        dir,
        false,
        p.bytes,
        progress,
        () => (sum = new PackSum()),
      ))!;
      // Kept all the same: it's what the server has, and the rest of the repository is sound.
      if (!sum.whole()) {
        damaged[at] = path;
        log(
          `${full}: ${path} fails git's own checksum as the server sends it: the server's copy is damaged`,
        );
      }
    });
    contents.objects.push(...packs);
    const found = damaged.filter((d): d is string => d !== undefined);
    if (found.length > 0) contents.damaged = found;
    const tables: { rows: number; sha256: string }[] = [];
    await pool([...m.tables.keys()], EXPORT_WIDTH, async (at) => {
      const t = m.tables[at]!;
      const file = join(dir, "tables", `${t.name}.jsonl`);
      const out = createWriteStream(file);
      out.write(JSON.stringify({ columns: t.columns }) + "\n");
      let after = 0,
        rows = 0;
      for (;;) {
        const page = await c.json<{ rows: unknown[]; next: number | null }>(
          "GET",
          `${api}/export/${m.id}/tables/${encodeURIComponent(t.name)}?after=${after}`,
        );
        for (const r of page.rows) out.write(JSON.stringify(r) + "\n");
        rows += page.rows.length;
        if (page.next === null) break;
        after = page.next;
      }
      await new Promise<void>((d, f) =>
        out.end((e: Error | null | undefined) =>
          e === null || e === undefined ? d() : f(e),
        ),
      );
      if (rows !== t.rows)
        throw new Error(
          `table ${t.name}: ${rows} rows read, the snapshot has ${t.rows}`,
        );
      tables[at] = { rows, sha256: await sha256File(file) };
    });
    m.tables.forEach((t, at) => (contents.tables[t.name] = tables[at]!));
    for (let i = 0; i < m.prefixes.length; i++) {
      let cursor = "";
      do {
        const page = await c.json<{
          objects: { path: string }[];
          cursor?: string | null;
        }>(
          "GET",
          `${api}/export/${m.id}/objects?prefix=${i}&cursor=${encodeURIComponent(cursor)}`,
        );
        // An object deleted after it was listed (a CI log past its window, an asset someone
        // removed) is recorded as gone, not a failure: the rows of the moment still name it, and
        // a restore's first retention pass removes what is past its window anyway.
        const got: (ObjectEntry | null)[] = [];
        await pool([...page.objects.keys()], EXPORT_WIDTH, async (at) => {
          got[at] = await download(
            c,
            api,
            m.id,
            page.objects[at]!.path,
            dir,
            true,
            undefined,
            progress,
          );
        });
        page.objects.forEach((o, at) => {
          const entry = got[at];
          if (entry !== null && entry !== undefined)
            contents.objects.push(entry);
          else (contents.gone ??= []).push(o.path);
        });
        cursor = page.cursor ?? "";
      } while (cursor !== "");
    }
    const grantsFile = join(dir, "grants.json");
    writeFileSync(
      grantsFile,
      JSON.stringify(
        // Who may use a wiki is its repository's to say: it has no grants of its own to ask for.
        isWikiExport(dir)
          ? ({ collaborators: [], teams: [], shutOut: [] } satisfies Grants)
          : await exportGrants(c, api, m.id),
        null,
        2,
      ) + "\n",
    );
    contents.grants = { sha256: await sha256File(grantsFile) };
    const keys = await exportKeys(c, api, m.id);
    const keysFile = join(dir, "keys.json");
    writeFileSync(keysFile, JSON.stringify(keys, null, 2) + "\n");
    contents.keys = {
      sha256: await sha256File(keysFile),
      keys: keys.keys.length,
      users: keys.users.length,
      used: keys.used.length,
    };
  } finally {
    clearInterval(told);
    clearInterval(hold);
    openExports.delete(m.id);
    await drop().catch(() => {});
  }
  contents.complete = true;
  contents.seconds = (Date.now() - t0) / 1000;
  writeFileSync(
    join(dir, "contents.json"),
    JSON.stringify(contents, null, 2) + "\n",
  );
  return contents;
}

/**
 * Whether a git pack's bytes are the ones git wrote: a pack ends with the SHA-1 of all before it. The
 * sha256 a backup records is of the bytes that came, so it vouches for a pack that came damaged.
 */
class PackSum {
  readonly #sum = createHash("sha1");
  #tail: Buffer = Buffer.alloc(0);
  update(chunk: Buffer): void {
    const all = Buffer.concat([this.#tail, chunk]);
    const end = Math.max(0, all.length - 20);
    this.#sum.update(all.subarray(0, end));
    this.#tail = all.subarray(end);
  }
  whole(): boolean {
    return this.#sum.digest().equals(this.#tail);
  }
}

/** The packs a finished earlier export lists, by path, each with the file it lies in. */
function heldPacks(
  previous: string,
): Map<string, { entry: ObjectEntry; file: string }> {
  const held = new Map<string, { entry: ObjectEntry; file: string }>();
  let contents: Contents;
  try {
    contents = JSON.parse(
      readFileSync(join(previous, "contents.json"), "utf8"),
    ) as Contents;
  } catch {
    return held; // None yet, or one that can't be read: every pack is fetched.
  }
  if (contents.complete !== true) return held;
  for (const entry of contents.objects)
    if (entry.path.startsWith("packs/"))
      held.set(entry.path, {
        entry,
        file: join(previous, localPath(entry.path)),
      });
  return held;
}

/**
 * An earlier export's pack linked into `dir`, with no fetch, or null for one to fetch: none held, not
 * the length the server lists, or bytes that aren't the ones recorded or fail git's own checksum, so
 * damage never passes into the next backup. A disk that takes no hard links has its packs fetched.
 */
async function reuse(
  held: { entry: ObjectEntry; file: string } | undefined,
  bytes: number,
  dir: string,
): Promise<ObjectEntry | null> {
  if (held === undefined || held.entry.size !== bytes) return null;
  const file = join(dir, localPath(held.entry.path));
  try {
    const h = createHash("sha256");
    const sum = new PackSum();
    for await (const chunk of createReadStream(
      held.file,
    ) as AsyncIterable<Buffer>) {
      h.update(chunk);
      sum.update(chunk);
    }
    if (h.digest("hex") !== held.entry.sha256 || !sum.whole()) return null;
    mkdirSync(dirname(file), { recursive: true });
    linkSync(held.file, file);
  } catch {
    return null;
  }
  return held.entry;
}

async function download(
  c: Client,
  api: string,
  id: string,
  path: string,
  dir: string,
  mayBeGone = false,
  /** The length it must come to, where the manifest says (a pack). */
  bytes?: number,
  /** Where the bytes that come are counted as they come, for the run's progress lines. */
  progress?: { bytes: number; objects: number },
  /** Told each try's bytes, a fresh one for each: a pack's own checksum (PackSum). */
  summed?: () => PackSum,
): Promise<ObjectEntry | null> {
  const file = join(dir, localPath(path));
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const r = await c.req(
      "GET",
      `${api}/export/${id}/object?path=${encodeURIComponent(path)}`,
      { ok: mayBeGone ? [200, 404] : [200] },
    );
    if (r.status === 404) {
      await r.arrayBuffer();
      return null;
    }
    const h = createHash("sha256");
    const sum = summed?.();
    let size = 0;
    try {
      await pipeline(
        Readable.fromWeb(r.body!),
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            h.update(chunk);
            sum?.update(chunk);
            size += chunk.length;
            if (progress !== undefined) progress.bytes += chunk.length;
            yield chunk;
          }
        },
        createWriteStream(file),
      );
      if (bytes !== undefined && size !== bytes)
        throw new Error(
          `${path}: ${String(size)} bytes came, the export lists ${String(bytes)}`,
        );
    } catch (e) {
      // Cut off or short: the whole object again, over what came.
      if (progress !== undefined) progress.bytes -= size;
      if (attempt >= BODY_TRIES) throw e;
      log(
        `GET ${api}/export/${id}/object: cut off after ${String(size)} bytes: ${told(e)}; trying again`,
      );
      await bodyWait(attempt);
      continue;
    }
    if (progress !== undefined) progress.objects++;
    return { path, size, sha256: h.digest("hex") };
  }
}

/** Check an export's files against contents.json. Returns problems ([] when whole). */
export async function verifyExport(dir: string): Promise<string[]> {
  const problems: string[] = [];
  const contents = JSON.parse(
    readFileSync(join(dir, "contents.json"), "utf8"),
  ) as Contents;
  if (contents.complete !== true) problems.push("the export did not finish");
  for (const [t, v] of Object.entries(contents.tables)) {
    const f = join(dir, "tables", `${t}.jsonl`);
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== v.sha256)
      problems.push(`${f} has changed`);
  }
  if (contents.grants !== undefined) {
    const f = join(dir, "grants.json");
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== contents.grants.sha256)
      problems.push(`${f} has changed`);
  }
  if (contents.keys !== undefined) {
    const f = join(dir, "keys.json");
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== contents.keys.sha256)
      problems.push(`${f} has changed`);
  }
  for (const o of contents.objects) {
    const f = join(dir, localPath(o.path));
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if (statSync(f).size !== o.size || (await sha256File(f)) !== o.sha256)
      problems.push(`${f} has changed`);
  }
  return problems;
}

/**
 * An empty repository made as GitHub makes one: the caller's own, or an organization's it may create
 * in. Nobody makes one in another person's namespace but an administrator (restoreRepo).
 */
async function makeOwn(
  c: Client,
  owner: string,
  name: string,
  full: string,
): Promise<void> {
  const me = await c.json<{ login: string }>("GET", "/api/v3/user");
  const mine = me.login.toLowerCase() === owner.toLowerCase();
  await c
    .json(
      "POST",
      mine
        ? "/api/v3/user/repos"
        : `/api/v3/orgs/${encodeURIComponent(owner)}/repos`,
      { body: { name } },
    )
    .catch((e: unknown) => {
      throw new Error(
        `${full} can't be made by ${me.login}: ${e instanceof Error ? e.message : String(e)}` +
          (mine
            ? ""
            : `. A repository is made by its owner, or in an organization by its members; if ${owner} is a person, they restore it themselves.`),
      );
    });
}

/** A name only a wiki may have now. A repository named so before wikis were kept its name. */
const NAMED_WIKI = /\.wiki$/i;

/** Restore the export in `dir` into `full` (made if it doesn't exist; it must be empty). */
export async function restoreRepo(c: Client, dir: string, full: string) {
  const problems = await verifyExport(dir);
  if (problems.length > 0)
    throw new Error(
      `the export in ${dir} isn't whole:\n  ${problems.join("\n  ")}`,
    );
  const m = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  ) as Manifest;
  const contents = JSON.parse(
    readFileSync(join(dir, "contents.json"), "utf8"),
  ) as Contents;
  const { owner, name } = ownerAndName(full);
  const wiki = NAMED_WIKI.test(name);
  // Its readers would be the other repository's, which may be public while this one was private.
  if (wiki && !isWikiExport(dir))
    throw new Error(
      `${full} is a repository of its own in the backup, and names ending .wiki are kept for wikis now: restore it under another name (backup restore <dir> <owner/name>)`,
    );
  const api = repoPath(owner + "/" + name);
  // As GitHub's REST: 404 both when it doesn't exist and when the caller can't read it.
  // REST answers 404 for every wiki, as GitHub's does, so a wiki isn't asked for there: making it
  // answers 200 when its repository already has one.
  let missing = wiki;
  if (!wiki) {
    const exists = await c.req("GET", v3Path({ owner, name }), {
      ok: [200, 404],
    });
    await exists.arrayBuffer();
    missing = exists.status === 404;
  }
  if (missing) {
    const admin = await c.req("GET", "/api/admin/repos?limit=1", {
      ok: [200, 403],
    });
    await admin.arrayBuffer();
    if (admin.status === 200) {
      // An administrator makes it under any owner. 422: it exists, unseen by one with no role there,
      // and the restore refuses it unless it's empty.
      const made = await c.req("POST", "/api/admin/repos", {
        body: wiki ? { owner, name, wiki } : { owner, name },
        // 200: a wiki its repository already has.
        ok: [200, 201, 422],
      });
      await made.arrayBuffer();
    } else if (wiki)
      throw new Error(
        `${full} is a wiki, and only an administrator can restore one`,
      );
    else await makeOwn(c, owner, name, full);
  }
  const { id } = await c.json<{ id: string }>("POST", `${api}/restore`, {
    body: { manifest: m },
  });
  for (const o of contents.objects)
    await upload(c, api, id, o, join(dir, localPath(o.path)));
  for (const t of m.tables) {
    if (t.unknown === true) {
      log(
        `${full}: ${t.name}'s ${String(t.rows)} rows stay in the copy: githost didn't know the table when it was exported`,
      );
      continue;
    }
    const lines = readFileSync(join(dir, "tables", `${t.name}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean);
    const { columns } = JSON.parse(lines.shift()!) as { columns: string[] };
    for (const rows of tablePages(lines))
      await c.json(
        "POST",
        `${api}/restore/${id}/tables/${encodeURIComponent(t.name)}`,
        { body: { columns, rows } },
      );
  }
  if (contents.keys !== undefined) await restoreKeys(c, api, id, dir);
  return c.json("POST", `${api}/restore/${id}/commit`);
}

/**
 * A table's rows in the pages a restore sends: each at most 2 MiB of JSON and at most 5,000 rows
 * (the export's own page; restore-ops refuses one over twice that), and never empty.
 */
export function* tablePages(
  lines: readonly string[],
  maxBytes = 2 << 20,
  maxRows = 5_000,
): Generator<unknown[]> {
  for (let i = 0; i < lines.length;) {
    const rows: unknown[] = [];
    let bytes = 0;
    for (
      let line = lines[i];
      line !== undefined &&
      (rows.length === 0 ||
        (bytes + line.length < maxBytes && rows.length < maxRows));
      line = lines[++i]
    ) {
      bytes += line.length;
      rows.push(JSON.parse(line));
    }
    yield rows;
  }
}

async function upload(
  c: Client,
  api: string,
  id: string,
  o: ObjectEntry,
  file: string,
) {
  const q = `path=${encodeURIComponent(o.path)}`;
  const size = statSync(file).size;
  const PART = 64 << 20;
  if (size <= PART) {
    await c.req("PUT", `${api}/restore/${id}/object?${q}`, {
      raw: readFileSync(file),
      headers: { "content-type": "application/octet-stream" },
    });
    return;
  }
  const { upload: u, partSize } = await c.json<{
    upload: string;
    partSize: number;
  }>("POST", `${api}/restore/${id}/uploads?${q}`);
  const fh = await open(file);
  const parts: unknown[] = [];
  try {
    for (let n = 1, off = 0; off < size; n++, off += partSize) {
      const buf = Buffer.alloc(Math.min(partSize, size - off));
      await fh.read(buf, 0, buf.length, off);
      parts.push(
        await c.json(
          "PUT",
          `${api}/restore/${id}/uploads/${u}/parts/${n}?${q}`,
          { raw: buf },
        ),
      );
    }
  } finally {
    await fh.close();
  }
  await c.json("POST", `${api}/restore/${id}/uploads/${u}/complete?${q}`, {
    body: { parts },
  });
}

// ---- accounts ----

/** Every page of a list that links the next one (Link: rel="next"). */
export async function* pages<T>(
  c: Client,
  path: string | null,
): AsyncGenerator<T[]> {
  while (path !== null) {
    const r = await c.req("GET", path);
    yield (await r.json()) as T[];
    const next = /<([^>]+)>;\s*rel="next"/.exec(
      r.headers.get("link") ?? "",
    )?.[1];
    path =
      next !== undefined
        ? new URL(next, c.base).pathname + new URL(next, c.base).search
        : null;
  }
}

// 2: an agent's creator (login) and grant (repositories by owner/name), so a restore rebuilds the
// agent tree no wider than it was. 1 is still read, failing closed where it can't tell (restoreAccounts).
// Since 2026-12-17 an agent's line also carries `chosen`, the ceiling a person chose for it, which a
// restore gives back with its grant (PUT /api/admin/accounts/:login/grant's `chosen`, the chooser's
// login read there, one gone since given to the agent's owner or the restoring administrator); a line
// without it had none to keep.
const ACCOUNTS_FORMAT = 2;

/**
 * Export the instance's accounts (an administrator's token) into `file`, one JSON line each:
 * profile, an org's members and teams, sign-in identities, the plan set for it. Never a token, session or secret.
 * One bounded request per account (and per page of an org's members). Returns the count.
 */
export async function exportAccounts(c: Client, file: string): Promise<number> {
  const tmp = `${file}.partial`;
  mkdirSync(dirname(file), { recursive: true });
  const out = createWriteStream(tmp);
  // The instance's sign-in settings and invites (never the claim: the restoring instance has its own).
  const {
    name,
    join: joinMode,
    domains,
    verifiedEmail,
    invites,
  } = await c.json<Signin>("GET", "/api/admin/signin");
  const signin = { name, join: joinMode, domains, verifiedEmail, invites };
  out.write(
    JSON.stringify({
      format: ACCOUNTS_FORMAT,
      exported_at: new Date().toISOString(),
      base: c.base,
      signin,
    }) + "\n",
  );
  let n = 0;
  // From D1's primary (GET /api/admin/export/accounts).
  for await (const page of pages<{ name: string }>(
    c,
    "/api/admin/export/accounts?limit=500",
  )) {
    for (const item of page) {
      const a = await c.json<Account>(
        "GET",
        `/api/admin/accounts/${encodeURIComponent(item.name)}`,
      );
      // The plan set for it, if plans are configured (404 when they aren't) and one was set (else the default).
      if (a.type !== "Bot") {
        const r = await c.req(
          "GET",
          `/api/v3/admin/accounts/${encodeURIComponent(a.login)}/plan`,
          { ok: [200, 404] },
        );
        if (r.status === 200)
          a.plan =
            ((await r.json()) as { assignment?: { plan: string } | null })
              .assignment ?? null;
        else await r.arrayBuffer();
        // Its agents holding all of its repositories, a page at a time.
        const held: AllOf[] = [];
        for (let after = 0; ;) {
          const page = await c.json<{
            agents: AllOf[];
            unnamed: number[];
            next: number | null;
          }>(
            "GET",
            `/api/admin/accounts/${encodeURIComponent(a.login)}/agents-all?after=${after}`,
          );
          held.push(...page.agents);
          for (const id of page.unnamed)
            log(
              `backup: accounts: agent ${id}, holding all of an owner's repositories, has no name here (or its giver hasn't), so that isn't in the backup`,
            );
          if (page.next === null) break;
          after = page.next;
        }
        if (held.length > 0) a.agentsAll = held;
      }
      if (a.type === "Organization") {
        const org = `/api/orgs/${encodeURIComponent(a.login)}`;
        // Every page, `after` the last row's key, until one comes back empty: a page can be
        // shorter than asked (100 at most) with more to come.
        const all = async <T>(path: string, key: (t: T) => string) => {
          const rows: T[] = [];
          for (let after = ""; ;) {
            const page = await c.json<T[]>(
              "GET",
              `${path}?limit=100&after=${encodeURIComponent(after)}`,
            );
            const last = page.at(-1);
            if (last === undefined) return rows;
            rows.push(...page);
            after = key(last);
          }
        };
        a.members = await all<Member>(`${org}/members`, (m) => m.login);
        a.teams = [];
        for (const t of await all<{ slug: string; name: string }>(
          `${org}/teams`,
          (t) => t.slug,
        )) {
          const members = await all<{ login: string; role?: string }>(
            `${org}/teams/${encodeURIComponent(t.slug)}/members`,
            (m) => m.login,
          );
          a.teams.push({
            slug: t.slug,
            name: t.name,
            members: members.map((m) => m.login),
            maintainers: members
              .filter((m) => m.role === "maintainer")
              .map((m) => m.login),
          });
        }
      }
      out.write(JSON.stringify(a) + "\n");
      n++;
    }
  }
  await new Promise<void>((d, f) =>
    out.end((e: Error | null | undefined) =>
      e === null || e === undefined ? d() : f(e),
    ),
  );
  renameSync(tmp, file);
  return n;
}

/** The acceptance interface's own accounts (lower case): restoreAccounts makes the organization alone. */
const INTERFACE_OWN: ReadonlySet<string> = new Set([
  "acceptance",
  "acceptance-agents",
]);

/**
 * Recreate the accounts in `file` on this instance (an administrator's token): people, then
 * organizations, then agents (whose owners must exist), then members and teams, then revocations.
 * Through the ordinary calls, so events and indexes follow. An account whose login is taken is
 * left as it is. Nobody gets a usable credential: people sign in again through their provider,
 * and an administrator gives agents new tokens. Returns {made, existing, failed}.
 */
export async function restoreAccounts(
  c: Client,
  file: string,
  only?: Only,
): Promise<AccountsRestored> {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const head = JSON.parse(lines.shift()!) as {
    format: number;
    signin?: Signin;
  };
  if (head.format !== ACCOUNTS_FORMAT && head.format !== 1)
    throw new Error(
      `accounts format ${head.format}: this githost reads 1 and ${ACCOUNTS_FORMAT}`,
    );
  // The acceptance interface's agents and their holder aren't restored: `acceptance-agents` is a
  // reserved name no create takes, and the interface that makes them (POST /acceptance/agents) takes
  // ACCEPTANCE_TOKEN alone, which opens nothing else a restore calls.
  const every = lines.map((l) => JSON.parse(l) as Account);
  const read = only === undefined ? every : selectAccounts(every, only);
  const own = (a: Account): boolean =>
    INTERFACE_OWN.has(a.login.toLowerCase()) ||
    INTERFACE_OWN.has((a.owner ?? "").toLowerCase());
  // The organization comes off it once it's made (below).
  const leftOut = read.filter(own).map((a) => a.login);
  const all = read.filter((a) => !own(a));
  const made: string[] = [],
    existing: string[] = [],
    failed: AccountFailure[] = [],
    grants: AgentGrant[] = [],
    agentsAll: (AllOf & { owner: string })[] = [];
  const step = async (
    a: { login: string },
    what: string,
    f: () => Promise<unknown>,
  ) => {
    try {
      await f();
    } catch (e) {
      failed.push({ login: a.login, step: what, error: (e as Error).message });
    }
  };
  const create = async (a: Account, path: string, body: unknown) => {
    const r = await c.req("POST", path, { body, ok: [201, 409] });
    const out =
      r.status === 201
        ? ((await r.json()) as {
            restore?: { creator?: string; grant?: string };
          })
        : (await r.arrayBuffer(), null);
    (r.status === 201 ? made : existing).push(a.login);
    return out;
  };
  const fresh = new Set();
  // Agents after their creators (an agent's agents after it): the chain is built from the creator.
  const byLogin = new Map<string, Account>(
    all.map((a): [string, Account] => [a.login.toLowerCase(), a]),
  );
  const depth = (a: Account, seen = 0): number => {
    const creator = a.creator ?? "";
    const up = creator !== "" ? byLogin.get(creator.toLowerCase()) : undefined;
    return up?.type === "Bot" && seen < 8 ? 1 + depth(up, seen + 1) : 0;
  };
  const bots = all
    .filter((a) => a.type === "Bot")
    .sort((x, y) => depth(x) - depth(y));
  const order = [
    ...all.filter((a) => a.type === "User"),
    ...all.filter((a) => a.type === "Organization"),
    ...bots,
  ];
  // What a restore tells the server about an agent (V2: it fails closed). Format 2 says who made it
  // and whether it had a grant (set once its repositories are back: restoreAll). Format 1 can't: a
  // person's agent is capped by its person anyway; an organization's comes back with no access.
  const tree = (a: Account) => {
    if (head.format >= 2)
      return {
        creator: a.creator ?? null,
        grant: a.grant !== undefined && a.grant !== null ? "pending" : null,
      };
    const login = a.owner ?? "";
    const owner = login !== "" ? byLogin.get(login.toLowerCase()) : undefined;
    return owner?.type === "Organization"
      ? { creator: null, grant: "empty" }
      : undefined;
  };
  for (const a of order)
    await step(a, "create", async () => {
      const ok =
        a.type === "Organization"
          ? await create(a, "/api/orgs", {
              login: a.login,
              fullName: a.name,
              bio: a.bio,
              baseRole: a.baseRole,
              // None yet: its members come back in a later step, its owners among them.
              owners: [],
            })
          : await create(a, "/api/principals", {
              name: a.login,
              kind: a.type === "Bot" ? "agent" : "user",
              admin: a.siteAdmin,
              owner: a.owner ?? undefined,
              fullName: a.name,
              bio: a.bio,
              token: false,
              ...(a.type === "Bot" && tree(a) !== undefined
                ? { restore: tree(a) }
                : {}),
            });
      if (ok !== null) fresh.add(a.login);
      const r = ok?.restore;
      if (r?.creator === "unresolved")
        failed.push({
          login: a.login,
          step: "creator",
          error: `its creator ${a.creator} isn't here, or can't have made it: restored with no access (an administrator grants it: PUT /api/admin/accounts/${a.login}/grant)`,
        });
      else if (r?.grant === "empty")
        failed.push({
          login: a.login,
          step: "creator",
          error:
            "format 1 can't say who made it: restored with no access (an org owner adopts it, or an administrator grants it)",
        });
      else if (r?.grant === "pending")
        grants.push({
          login: a.login,
          grant: a.grant,
          chosen: a.chosen ?? null,
        });
    });
  const agents = new Set(
    all.filter((a) => a.type === "Bot").map((a) => a.login.toLowerCase()),
  );
  for (const a of all) {
    if (!fresh.has(a.login)) continue;
    const org = `/api/orgs/${encodeURIComponent(a.login)}`;
    // People first: a person's agent is a member only while they are. An agent owns no organization,
    // so one an older backup has as an owner comes back as a member, and the report says so.
    const isAgent = (login: string): boolean => agents.has(login.toLowerCase());
    for (const m of (a.members ?? []).toSorted(
      (x, y) => Number(isAgent(x.login)) - Number(isAgent(y.login)),
    )) {
      const demoted = m.role === "owner" && isAgent(m.login);
      await step(a, `member ${m.login}`, () =>
        c.json(
          "PUT",
          `/api/admin/orgs/${encodeURIComponent(a.login)}/members/${encodeURIComponent(m.login)}`,
          { body: { role: demoted ? "member" : m.role } },
        ),
      );
      if (demoted)
        failed.push({
          login: a.login,
          step: `member ${m.login}`,
          error:
            "an agent can't own an organization: restored as a member (a person who owns it can make another person an owner)",
        });
    }
    for (const t of a.teams ?? []) {
      await step(a, `team ${t.slug}`, () =>
        c.json("POST", `${org}/teams`, {
          body: { name: t.name, slug: t.slug },
        }),
      );
      const maintainers = new Set(t.maintainers ?? []);
      for (const l of t.members)
        await step(a, `team ${t.slug} member ${l}`, () =>
          c.json(
            "PUT",
            `${org}/teams/${encodeURIComponent(t.slug)}/members/${encodeURIComponent(l)}`,
            maintainers.has(l) ? { body: { role: "maintainer" } } : undefined,
          ),
        );
    }
    if (a.plan !== undefined && a.plan !== null)
      await step(a, `plan ${a.plan.plan}`, () =>
        c.json(
          "PUT",
          `/api/v3/admin/accounts/${encodeURIComponent(a.login)}/plan`,
          { body: a.plan },
        ),
      );
    if (a.rateLimit !== undefined && a.rateLimit !== null)
      await step(a, "rate limit", () =>
        c.json(
          "PATCH",
          `/api/v3/admin/users/${encodeURIComponent(a.login)}/rate_limit`,
          { body: { rate_limit: a.rateLimit } },
        ),
      );
    for (const id of a.identities ?? [])
      await step(a, `identity ${id.provider}`, () =>
        c.json(
          "POST",
          `/api/admin/accounts/${encodeURIComponent(a.login)}/identities`,
          { body: id },
        ),
      );
    if (a.revoked === true)
      await step(a, "revoke", () =>
        c.req(
          "DELETE",
          `/api/principals/${encodeURIComponent(a.login)}/token`,
          { ok: [204] },
        ),
      );
  }
  // The acceptance organization is made as any other, so its repositories have their owner back.
  const ownOrg = read.find((a) => own(a) && a.type === "Organization");
  if (ownOrg !== undefined)
    await step(ownOrg, "create", async () => {
      await create(ownOrg, "/api/orgs", {
        login: ownOrg.login,
        fullName: ownOrg.name,
        bio: ownOrg.bio,
        baseRole: ownOrg.baseRole,
        owners: [],
      });
      leftOut.splice(leftOut.indexOf(ownOrg.login), 1);
    });
  // The sign-in settings, then the invites (after the identities, which would use them up again).
  const s = head.signin;
  if (s !== undefined) {
    const it = { login: "(sign-in settings)" };
    await step(it, "instance name", () =>
      c.json("PUT", "/api/admin/instance", { body: { name: s.name } }),
    );
    await step(it, "join policy", () =>
      c.json("PUT", "/api/admin/signin", {
        body: {
          join: s.join,
          domains: s.domains,
          verifiedEmail: s.verifiedEmail,
        },
      }),
    );
    for (const i of s.invites ?? [])
      await step(it, `invite ${i.email}`, () =>
        c.json("POST", "/api/admin/signin/invites", { body: i }),
      );
  }
  // Only an owner made here: one that was here already keeps what it holds.
  for (const a of all)
    if (fresh.has(a.login))
      for (const held of a.agentsAll ?? [])
        agentsAll.push({ owner: a.login, ...held });
  return { made, existing, leftOut, failed, grants, agentsAll };
}

/**
 * Give restored agents their grants back, with any choice a person made of them (#105), once their
 * repositories are restored (the names must resolve here). One that doesn't stays with no access and is listed. A repository just restored
 * reaches the read copy a moment later: a missing one is asked again for up to 30 s.
 */
export async function regrantAgents(
  c: Client,
  grants: AgentGrant[],
): Promise<AccountFailure[]> {
  const failed: AccountFailure[] = [];
  for (const g of grants) {
    for (const t0 = Date.now(); ;) {
      const r = await c.req(
        "PUT",
        `/api/admin/accounts/${encodeURIComponent(g.login)}/grant`,
        {
          body: { grant: g.grant, chosen: g.chosen ?? null },
          ok: [200, 422, 404],
        },
      );
      const text = await r.text();
      if (r.status === 200) break;
      if (/no repository/.test(text) && Date.now() - t0 < 30_000) {
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      failed.push({
        login: g.login,
        step: "grant",
        error: `${text.slice(0, 200)}: left with no access`,
      });
      break;
    }
  }
  return failed;
}

/**
 * Give restored agents "all of" their owners' repositories back, with the giver the backup names, after
 * their own grants: the shut-out rows are back by then, so none gets into a repository it was kept out
 * of. An agent whose makers the owner's Tenant doesn't know yet (503) is asked again for up to 30 s. One
 * that isn't given back stays with what its own rows give, and is listed.
 */
export async function restoreAgentsAll(
  c: Client,
  held: readonly (AllOf & { owner: string })[],
): Promise<AccountFailure[]> {
  const failed: AccountFailure[] = [];
  for (const h of held) {
    for (const t0 = Date.now(); ;) {
      const r = await c.req(
        "PUT",
        `/api/admin/accounts/${encodeURIComponent(h.owner)}/agents/${encodeURIComponent(h.login)}/all`,
        {
          body: {
            role: h.role,
            ...(h.giverRoot !== null ? { giverRoot: h.giverRoot } : {}),
          },
          ok: [200, 404, 422, 503],
        },
      );
      const text = await r.text();
      if (r.status === 200) break;
      if (r.status === 503 && Date.now() - t0 < 30_000) {
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      failed.push({
        login: h.login,
        step: "all-of",
        error: `${text.slice(0, 200)}: not given all of ${h.owner}'s repositories`,
      });
      break;
    }
  }
  return failed;
}

/** A row of an export's table, by column name: values as the JSONL holds them. */
type ExportRow = Record<string, unknown>;

/**
 * Grant a restored repository's export's collaborators and teams again, by login and slug, and shut
 * its shut-out agents out again, on an instance whose accounts were restored first. They go first,
 * so none gets in through its maker's grant meanwhile. Returns what failed.
 */
export async function regrant(
  c: Client,
  dir: string,
  full: string,
): Promise<Failure[]> {
  const failed: Failure[] = [];
  const rows = (t: string): ExportRow[] => {
    const f = join(dir, "tables", `${t}.jsonl`);
    if (!existsSync(f)) return [];
    const [h, ...ls] = readFileSync(f, "utf8").split("\n").filter(Boolean);
    const { columns } = JSON.parse(h!) as { columns: string[] };
    return ls.map((l) =>
      Object.fromEntries(
        (JSON.parse(l) as unknown[]).map((v, i): [string, unknown] => [
          columns[i]!,
          v,
        ]),
      ),
    );
  };
  // The grant columns read: text (refs may be null or absent), or the export isn't one this tool wrote.
  const text = (r: ExportRow, k: string): string => {
    const v = r[k];
    if (typeof v === "string") return v;
    throw new Error(`${full}: an exported grant's ${k} isn't text`);
  };
  const textOrNull = (r: ExportRow, k: string): string | null =>
    (r[k] ?? null) === null ? null : text(r, k);
  const where = ownerAndName(full);
  const at = where.owner + "/" + where.name;
  const api = repoPath(at);
  // grants.json, as this tool writes it now; an export from main held them as its tables.
  const file = join(dir, "grants.json");
  const grants: Grants = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Grants)
    : {
        collaborators: rows("collaborators").map((r) => {
          const refs = textOrNull(r, "refs");
          return {
            login: text(r, "login"),
            role: text(r, "role"),
            refs:
              refs !== null && refs !== ""
                ? (JSON.parse(refs) as string[])
                : null,
            paths: null,
          };
        }),
        teams: rows("team_grants").map((r) => ({
          slug: text(r, "slug"),
          role: text(r, "role"),
        })),
      };
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  for (const agent of grants.shutOut ?? [])
    await c
      .json(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(at)}/grants/${encodeURIComponent(agent)}`,
        { body: { role: null } },
      )
      .catch((e: unknown) =>
        failed.push({ shutOut: agent, error: message(e) }),
      );
  for (const g of grants.collaborators)
    await c
      .json(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(at)}/grants/${encodeURIComponent(g.login)}`,
        {
          body: {
            role: g.role,
            refs: g.refs,
            paths: g.paths,
            ...(g.giverRoot !== undefined && g.giverRoot !== null
              ? { giverRoot: g.giverRoot }
              : {}),
          },
        },
      )
      .catch((e: unknown) =>
        failed.push({ grant: g.login, error: message(e) }),
      );
  for (const g of grants.teams)
    await c
      .json("PUT", `${api}/teams/${encodeURIComponent(g.slug)}`, {
        body: { role: g.role },
      })
      .catch((e: unknown) => failed.push({ team: g.slug, error: message(e) }));
  return failed;
}

/** The export id a changed start still names, when what arrived parses and has one; else undefined. */
function startedId(bytes: Buffer): string | undefined {
  try {
    const m: unknown = JSON.parse(bytes.toString("utf8"));
    const id: unknown =
      typeof m === "object" && m !== null ? Reflect.get(m, "id") : undefined;
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start an export, and once more when its manifest arrived changed (a digest that doesn't match): the export it
 * started is dropped if what arrived still names it, and a fresh one starts. A changed manifest otherwise cost
 * the repository the whole run (program-history, 2026-12-17). Once: a second mismatch fails the repository.
 */
async function startExport(
  c: Client,
  api: string,
  full: string,
): Promise<Manifest> {
  try {
    return await c.json<Manifest>("POST", `${api}/export`);
  } catch (e) {
    if (e instanceof StatusError && e.status === 404)
      throw new RepoGone(full, e.message);
    if (!(e instanceof DigestMismatch)) throw e;
    // Only an id read from a body that still parses: a changed byte could spell another export's id, a
    // concurrent run's, and deleting that would cost it its run (rev-wire). Otherwise it's left to expire.
    const id = startedId(e.bytes);
    if (id !== undefined)
      await c.req("DELETE", `${api}/export/${id}`, { ok: [204, 404] });
    log(
      `${full}: its export's start arrived changed (${id === undefined ? "its id unreadable, left to expire" : "dropped"}); once more on a fresh one`,
    );
    return await c.json<Manifest>("POST", `${api}/export`);
  }
}

/**
 * exportRepo, and once more on a fresh export if the first was dropped under it (`no such export`).
 * A deploy that changes the repo Worker drops every snapshot an upgrade outlives (export-upgrade), so
 * without this a run that spans a deploy loses every repository still downloading, and the largest
 * always is one. Only once: a second drop means a second deploy or something else, and the
 * repository is recorded as failed, as before.
 */
export async function exportFresh(
  c: Client,
  full: string,
  dir: string,
  previous?: string,
): Promise<Contents> {
  try {
    return await exportRepo(c, full, dir, previous);
  } catch (e) {
    if (!(e as Error).message.includes("no such export")) throw e;
    log(`${full}: its export was dropped mid-run; once more on a fresh one`);
    return await exportRepo(c, full, dir, previous);
  }
}

/** The full names a repository listing answers, a page at a time; a full page links the next (Link: rel="next"). */
export async function* repoPages(
  c: Client,
  first: string,
): AsyncGenerator<string[]> {
  for (let path: string | null = first; path !== null;) {
    const r = await c.req("GET", path);
    const repos = (await r.json()) as { full_name?: string; name: string }[];
    yield repos.map((repo) => repo.full_name ?? repo.name);
    const next = /<([^>]+)>;\s*rel="next"/.exec(
      r.headers.get("link") ?? "",
    )?.[1];
    path =
      next !== undefined
        ? new URL(next, c.base).pathname + new URL(next, c.base).search
        : null;
  }
}

/** Back up every repository the token can see, one at a time. Returns {done, failed, gone}. */
export async function backupAll(
  c: Client,
  dir: string,
): Promise<{
  accounts: number | null;
  done: string[];
  failed: Failure[];
  gone: string[];
  /** The packs this githost holds damaged, by repository: those fail git's own checksum as it serves them. */
  storeDamaged: { repo: string; packs: string[] }[];
  /** The Projects saved, by `owner/number`; null when it isn't an administrator's token. */
  projects: string[] | null;
}> {
  const done: string[] = [],
    failed: Failure[] = [],
    gone: string[] = [],
    storeDamaged: { repo: string; packs: string[] }[] = [];
  // The version the instance runs, so the way back is to redeploy it and restore this onto it. An
  // instance too old to say has none.
  const version = await c
    .json<{ version?: unknown }>("GET", "/api/instance")
    .then((i) => (typeof i.version === "string" ? i.version : undefined))
    .catch(() => undefined);
  // The accounts first (an administrator's token; anyone else's backup is of repositories only).
  let accounts: number | null = null;
  const admin = await c.req("GET", "/api/admin/export/accounts?limit=1", {
    ok: [200, 403],
  });
  await admin.arrayBuffer();
  if (admin.status === 200) {
    try {
      accounts = await exportAccounts(c, join(dir, "accounts.jsonl"));
      log(`accounts: ${accounts}`);
    } catch (e) {
      failed.push({ accounts: true, error: (e as Error).message });
      log(`accounts: FAILED ${(e as Error).message}`);
    }
  } else log("accounts: skipped (not an administrator's token)");
  // Every repository for an administrator (GET /api/admin/repos, the directory's), else the
  // caller's own (GET /api/repos).
  const listing =
    admin.status === 200
      ? "/api/admin/repos?limit=500"
      : "/api/repos?limit=500";
  const answers = new Map<string, string>();
  // The whole list first, each name given its published stand-in in the listing's order, then
  // REPO_WIDTH at a time. A failure is the one repository's: the others go on.
  const names: string[] = [];
  for await (const page of repoPages(c, listing)) names.push(...page);
  if (published)
    for (const name of names)
      if (!unnamed.has(name))
        unnamed.set(name, `repository ${String(unnamed.size + 1)}`);
  await pool(names, REPO_WIDTH, async (name) => {
    const target = join(dir, ...name.split("/"));
    const tmp = `${target}.partial`;
    try {
      const t = await exportFresh(c, name, tmp, target);
      rmSync(target, { recursive: true, force: true });
      renameSync(tmp, target);
      done.push(name);
      if (t.damaged !== undefined)
        storeDamaged.push({ repo: name, packs: t.damaged });
      log(
        `${name}: ${Object.values(t.tables).reduce((a, x) => a + x.rows, 0)} rows, ${t.objects.length} objects, ${t.seconds!.toFixed(1)}s`,
      );
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      if (e instanceof RepoGone) {
        gone.push(name);
        answers.set(name, e.answer);
        log(`${name}: deleted during the run`);
      } else {
        failed.push({ repo: name, error: (e as Error).message });
        log(`${name}: FAILED ${(e as Error).message}`);
      }
    }
  });
  const order = new Map(names.map((n, i) => [n, i]));
  const listed = (a: string, b: string) => order.get(a)! - order.get(b)!;
  done.sort(listed);
  gone.sort(listed);
  // A 404 alone doesn't make a repository gone: a route or a seal at fault would answer it for every
  // repository, and the run would call itself healthy having saved nothing. So when any answered 404,
  // the same listing is read again, and one that's still listed is a failure, with its 404.
  if (gone.length > 0) {
    const listed = new Set<string>();
    for await (const page of repoPages(c, listing))
      for (const name of page) listed.add(name);
    for (const name of gone.filter((n) => listed.has(n))) {
      gone.splice(gone.indexOf(name), 1);
      const error = `listed still, yet its export answered 404: ${answers.get(name) ?? ""}`;
      failed.push({ repo: name, error });
      log(`${name}: FAILED ${error}`);
    }
  }
  // The Projects after the repositories whose issues they hold (backup-projects.ts).
  let projects: string[] | null = null;
  if (admin.status === 200)
    try {
      const p = await backupProjects(c, dir, log);
      projects = p.done;
      failed.push(...p.failed);
    } catch (e) {
      projects = [];
      failed.push({ project: "projects", error: (e as Error).message });
      log("projects: FAILED to list them");
    }
  writeFileSync(
    join(dir, "backup.json"),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        base: c.base,
        version,
        accounts,
        done,
        failed,
        gone,
        storeDamaged,
        projects,
      },
      null,
      2,
    ) + "\n",
  );
  return { accounts, done, failed, gone, storeDamaged, projects };
}

/**
 * Restore a whole backup (backupAll's directory) onto an instance, typically a new one: the
 * accounts, then each repository under its own name, then each repository's grants again, then each
 * Project under its owner and number.
 * Repositories that already exist and aren't empty are reported, not touched.
 */
/**
 * Give the retired agents a backup's rows name their names back. The accounts file carries only live
 * ones, and a login the target doesn't have restores as the ghost, so each of an organization's is
 * made a placeholder: an agent already retired, with no token, grant or budget, that history can
 * name. Returns how many were named, and how many couldn't be (an agent of a person, or of an owner
 * that isn't here), whose rows show the ghost.
 */
async function nameRetired(
  c: Client,
  dir: string,
  repos: readonly string[],
  projects: readonly string[],
): Promise<{ named: number; unnamed: number }> {
  const accounts = readFileSync(join(dir, "accounts.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(1)
    .map((l) => JSON.parse(l) as Account);
  const live = new Set(accounts.map((a) => a.login.toLowerCase()));
  const orgs = new Set(
    accounts
      .filter((a) => a.type === "Organization")
      .map((a) => a.login.toLowerCase()),
  );
  const missing = new Map<string, string>();
  for (const full of repos) {
    const f = join(dir, ...full.split("/"), "tables", "people.jsonl");
    if (!existsSync(f)) continue;
    const [h, ...rows] = readFileSync(f, "utf8").split("\n").filter(Boolean);
    const at = (JSON.parse(h!) as { columns: string[] }).columns.indexOf(
      "login",
    );
    for (const r of rows) {
      const login = (JSON.parse(r) as unknown[])[at];
      if (typeof login === "string" && !live.has(login.toLowerCase()))
        missing.set(login.toLowerCase(), login);
    }
  }
  for (const p of projects)
    for (const login of peopleOf(projectDir(dir, p)))
      if (!live.has(login.toLowerCase()))
        missing.set(login.toLowerCase(), login);
  let named = 0;
  let unnamed = 0;
  for (const login of missing.values()) {
    const owner = login.slice(0, Math.max(0, login.indexOf("/")));
    if (!orgs.has(owner.toLowerCase())) {
      unnamed++;
      continue;
    }
    // 409: an agent here has or had the name, and the rows take it.
    const r = await c.req("POST", "/api/principals", {
      body: { name: login, kind: "agent", owner, placeholder: true },
      ok: [200, 201, 409, 422],
    });
    await r.arrayBuffer();
    if (r.status === 422) unnamed++;
    else named++;
  }
  return { named, unnamed };
}

/**
 * What `restore-all --only` names: accounts by login and repositories as owner/name, lower case. A
 * builder's copy of one account or one repository to test against, without the rest of a backup.
 */
export interface Only {
  readonly accounts: ReadonlySet<string>;
  readonly repos: ReadonlySet<string>;
}

/** `--only`'s list: `login` or `owner/name`, comma-separated. */
export function parseOnly(list: string): Only {
  const names = list
    .split(",")
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
  return {
    accounts: new Set(names.filter((n) => !n.includes("/"))),
    repos: new Set(names.filter((n) => n.includes("/"))),
  };
}

/** Whether `only` takes repository `full`: named, or owned by an account it names. */
const takesRepo = (only: Only, full: string): boolean =>
  only.repos.has(full.toLowerCase()) ||
  only.accounts.has(ownerAndName(full).owner.toLowerCase());

/**
 * The accounts `only` takes: those it names and the owners of the repositories it names, with each
 * one's agents and, for an organization, its members (a grant to anyone else is reported).
 */
function selectAccounts(all: readonly Account[], only: Only): Account[] {
  const want = new Set([
    ...only.accounts,
    ...[...only.repos].map((r) => ownerAndName(r).owner.toLowerCase()),
  ]);
  for (const a of all)
    if (want.has(a.login.toLowerCase()))
      for (const m of a.members ?? []) want.add(m.login.toLowerCase());
  return all.filter(
    (a) =>
      want.has(a.login.toLowerCase()) ||
      want.has((a.owner ?? "").toLowerCase()),
  );
}

/** Whether the export in `dir` is of a repository that was public when it was taken, by its manifest. */
function wasPublic(dir: string): boolean {
  const m = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  ) as Manifest;
  return m.repo.visibility === "public";
}

/**
 * Make public again, of a restored backup's repositories, those `only` takes that it says were. Always
 * by name, so one that came back incomplete is never published unseen. The instance refuses one that
 * wasn't restored from such a backup, or that anyone has worked in since. A wiki follows its repository.
 */
export async function publishRestored(
  c: Client,
  dir: string,
  only: Only,
): Promise<{ published: string[]; failed: Failure[] }> {
  const b = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8")) as {
    done: string[];
  };
  const published: string[] = [];
  const failed: Failure[] = [];
  for (const name of b.done) {
    const at = join(dir, ...name.split("/"));
    if (!takesRepo(only, name) || isWikiExport(at) || !wasPublic(at)) continue;
    try {
      const { owner, name: repo } = ownerAndName(name);
      await c.json("POST", `${repoPath(owner + "/" + repo)}/restore/publish`);
      published.push(name);
      log(`${name}: public`);
    } catch (e) {
      const error = `not made public: ${(e as Error).message}`;
      failed.push({ repo: name, error });
      log(`${name}: ${error}`);
    }
  }
  return { published, failed };
}

/**
 * Everything comes back private. `wasPublic` names what the backup had public and came back whole, for
 * publishRestored; `incomplete`, what it had public and something of it failed, which stays private
 * until the operator has looked.
 */
export async function restoreAll(
  c: Client,
  dir: string,
  only?: Only,
): Promise<{
  accounts: AccountsRestored | null;
  done: string[];
  /** The Projects brought back, by `owner/number`. */
  projects: string[];
  failed: Failure[];
  wasPublic: string[];
  incomplete: string[];
}> {
  const b = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8")) as {
    done: string[];
    projects?: string[] | null;
  };
  const out: Awaited<ReturnType<typeof restoreAll>> = {
    accounts: null,
    done: [],
    projects: [],
    failed: [],
    wasPublic: [],
    incomplete: [],
  };
  if (existsSync(join(dir, "accounts.jsonl"))) {
    out.accounts = await restoreAccounts(c, join(dir, "accounts.jsonl"), only);
    for (const f of out.accounts.failed)
      out.failed.push({ account: f.login, step: f.step, error: f.error });
  }
  // The repository each wiki belongs to.
  const parents = new Map(
    b.done.flatMap((n) =>
      NAMED_WIKI.test(n) && isWikiExport(join(dir, ...n.split("/")))
        ? [[n, n.replace(NAMED_WIKI, "")] as const]
        : [],
    ),
  );
  const taken = b.done.filter(
    (n) =>
      only === undefined ||
      takesRepo(only, n) ||
      takesRepo(only, parents.get(n) ?? n),
  );
  // Wikis last: each is made in its repository, which has to be back first.
  const names = [
    ...taken.filter((n) => !parents.has(n)),
    ...taken.filter((n) => parents.has(n)),
  ];
  // With --only, those of the accounts it names.
  const projects = (b.projects ?? []).filter(
    (p) =>
      only === undefined ||
      only.accounts.has(ownerAndName(p).owner.toLowerCase()),
  );
  // Before the rows that name them.
  if (out.accounts !== null) {
    const retired = await nameRetired(c, dir, names, projects);
    if (retired.named + retired.unnamed > 0)
      log(
        `${retired.named} retired agents named again for history; ${retired.unnamed} can't be, and show as the ghost`,
      );
  }
  for (const name of names) {
    try {
      // A repository by that name that isn't the backup's doesn't get the backup's wiki.
      const parent = parents.get(name);
      if (parent !== undefined && !out.done.includes(parent))
        throw new Error(
          `${parent}, whose wiki this is, wasn't restored in this run: once it's back, restore this one on its own (backup restore <dir> ${name})`,
        );
      await restoreRepo(c, join(dir, ...name.split("/")), name);
      if (parent !== undefined) {
        // Its grants are its repository's.
        out.done.push(name);
        log(`${name}: restored`);
        continue;
      }
      // A grant to one of the acceptance interface's own agents isn't a failure: they were left out.
      const leftOut = new Set(
        (out.accounts?.leftOut ?? []).map((l) => l.toLowerCase()),
      );
      for (const f of await regrant(c, join(dir, ...name.split("/")), name)) {
        const who = "grant" in f ? f.grant : "shutOut" in f ? f.shutOut : "";
        if (typeof who === "string" && leftOut.has(who.toLowerCase())) continue;
        out.failed.push({ repo: name, ...f });
      }
      out.done.push(name);
      log(`${name}: restored`);
    } catch (e) {
      out.failed.push({ repo: name, error: (e as Error).message });
      log(`${name}: FAILED ${(e as Error).message}`);
    }
  }
  // Then the Projects, whose items are issues of the repositories just put back.
  const back = new Set(out.done);
  for (const name of projects)
    try {
      await restoreProject(c, projectDir(dir, name), back);
      out.projects.push(name);
      log(`project ${name}: restored, private`);
    } catch (e) {
      out.failed.push({ project: name, error: (e as Error).message });
      log(`project ${name}: FAILED ${(e as Error).message}`);
    }
  // Agents' grants last: they name repositories, which are back now.
  for (const f of await regrantAgents(c, out.accounts?.grants ?? []))
    out.failed.push({ account: f.login, step: f.step, error: f.error });
  for (const f of await restoreAgentsAll(c, out.accounts?.agentsAll ?? []))
    out.failed.push({ account: f.login, step: f.step, error: f.error });
  // A wiki that didn't come back leaves its repository incomplete too.
  const troubled = new Set(
    out.failed.flatMap((f) =>
      "repo" in f && typeof f.repo === "string"
        ? [parents.get(f.repo) ?? f.repo]
        : [],
    ),
  );
  for (const name of names)
    if (!parents.has(name) && wasPublic(join(dir, ...name.split("/"))))
      (troubled.has(name) ? out.incomplete : out.wasPublic).push(name);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  dropExportsOnSignal();
  // The command and its operands; an empty one ("") reads as missing, as does an unset variable.
  const [cmd, a, b] = process.argv
    .slice(2, 5)
    .map((s) => (s === "" ? undefined : s));
  const need = () => {
    const base = env("GITHOST_URL"),
      token = env("GITHOST_TOKEN");
    if (base === undefined || token === undefined)
      die(
        "set GITHOST_URL and GITHOST_TOKEN (a repository admin's or the instance admin's token)",
      );
    return client(base, token, answerWithin, PER_SECOND);
  };
  /** `--only`'s list, or undefined without one. */
  const onlyFlag = (): Only | undefined => {
    const at = process.argv.indexOf("--only");
    if (at === -1) return undefined;
    const list = process.argv[at + 1];
    if (list === undefined || list.startsWith("--"))
      return die("--only takes a list: login or owner/name, comma-separated");
    return parseOnly(list);
  };
  // The bucket a copy goes to (backup-upload.ts): R2's S3 API, or any S3-compatible one.
  const bucket = (): Target => {
    const t = targetFromEnv(env);
    if (Array.isArray(t))
      die(`set ${t.join(", ")} (a token for that bucket alone)`);
    return t;
  };
  try {
    if (cmd === "export" && a !== undefined && b !== undefined)
      log(
        `exported ${a}: ${JSON.stringify(
          await exportRepo(need(), a, resolve(b)),
          (k, v: unknown) => (k === "objects" ? (v as unknown[]).length : v),
        )}`,
      );
    else if (cmd === "restore" && a !== undefined && b !== undefined)
      log(
        `restored ${b}: ${JSON.stringify(await restoreRepo(need(), resolve(a), b))}`,
      );
    else if (cmd === "backup" && a !== undefined) {
      mkdirSync(resolve(a), { recursive: true });
      const r = await backupAll(need(), resolve(a));
      log(
        `backed up ${r.done.length} repositories${r.projects === null ? "" : ` and ${String(r.projects.length)} Projects`}${r.failed.length > 0 ? `; ${r.failed.length} FAILED (backup.json)` : ""}${r.storeDamaged.length > 0 ? `; ${r.storeDamaged.length} hold packs damaged on the server (backup.json)` : ""}`,
      );
      if (r.failed.length > 0) process.exit(1);
    } else if (cmd === "restore-all" && a !== undefined) {
      const publish = process.argv.includes("--publish");
      const r = await restoreAll(need(), resolve(a), onlyFlag());
      log(
        `restored ${r.done.length} repositories and ${String(r.projects.length)} Projects${r.accounts !== null ? `, ${r.accounts.made.length} accounts made (${r.accounts.existing.length} already there${r.accounts.leftOut.length > 0 ? `; the acceptance interface's own left out: ${r.accounts.leftOut.join(", ")}` : ""})` : ""}`,
      );
      for (const f of r.failed) log(`FAILED ${JSON.stringify(f)}`);
      // Last, once everything else is back.
      let unpublished = 0;
      if (r.wasPublic.length > 0) {
        const these = r.wasPublic.join(",");
        if (publish)
          unpublished = (
            await publishRestored(need(), resolve(a), parseOnly(these))
          ).failed.length;
        else
          log(
            `${r.wasPublic.length} repositories were public when the backup was taken, and are private here:\n  ${r.wasPublic.join("\n  ")}\nAny made private since the backup is in this list too. To make them public, take those out and run:\n  pnpm backup publish ${a} --only ${these}`,
          );
      }
      if (r.incomplete.length > 0)
        log(
          `${r.incomplete.length} more were public and something of each failed above, so they stay private:\n  ${r.incomplete.join("\n  ")}`,
        );
      if (r.failed.length + unpublished > 0) process.exit(1);
    } else if (cmd === "publish" && a !== undefined) {
      const only =
        onlyFlag() ??
        die(
          "publish takes --only: the repositories to make public, as restore-all lists them",
        );
      const r = await publishRestored(need(), resolve(a), only);
      log(`made ${r.published.length} repositories public`);
      if (r.failed.length > 0) process.exit(1);
    } else if (cmd === "accounts" && a !== undefined)
      log(`exported ${await exportAccounts(need(), resolve(a))} accounts`);
    else if (
      cmd === "pitr" &&
      a !== undefined &&
      ["repo", "account"].includes(a) &&
      b !== undefined
    ) {
      // pitr <repo|account> <name> --at <ISO time> | --bookmark <bookmark>
      const rest = process.argv.slice(5);
      const flag = (f: string) =>
        rest.indexOf(f) >= 0 ? rest[rest.indexOf(f) + 1] : undefined;
      const r = await need().json<{
        object: string;
        name: string;
        undo: string;
        missing_packs?: unknown[];
      }>("POST", "/api/admin/pitr", {
        body: {
          object: a,
          name: b,
          at: flag("--at"),
          bookmark: flag("--bookmark"),
        },
      });
      log(JSON.stringify(r, null, 2));
      log(
        `recovered ${r.object} ${r.name}. To undo: pnpm backup pitr ${a} ${b} --bookmark ${r.undo}`,
      );
      if (r.missing_packs !== undefined && r.missing_packs.length > 0)
        log(
          `WARNING: ${r.missing_packs.length} packs the recovered refs need are gone from R2; restore this repository from its export instead`,
        );
    } else if (cmd === "upload" && a !== undefined && b !== undefined) {
      // The commit the instance ran: backup.json's version, unless given.
      const u = await uploadCopy(
        resolve(a),
        b,
        process.argv[5] ?? null,
        bucket(),
        verifyExport,
      );
      log(
        `uploaded ${b}/${u.entry.dir}: ${u.entry.repositories} repositories, ${u.packsSent} packs sent and ${u.packsHeld} already there, ${u.others} other files, ${(u.bytes / 2 ** 20).toFixed(0)} MiB`,
      );
      // An operator's own run: the names are theirs to see.
      for (const k of u.damaged)
        log(
          `WARNING: ${k} isn't the pack its key names: passed over for the next key`,
        );
    } else if (cmd === "download" && a !== undefined && b !== undefined) {
      const d = await downloadCopy(
        a,
        resolve(b),
        bucket(),
        verifyExport,
        process.argv[5],
      );
      log(
        `downloaded ${a}/${d.entry.dir}, taken ${d.entry.at} on githost ${d.entry.sha}: ${d.repositories.length} repositories verified${d.entry.failed > 0 ? ` (${d.entry.failed} failed when it was taken and aren't in it: see its backup.json)` : ""}, ${d.fetched} files fetched (${(d.bytes / 2 ** 20).toFixed(0)} MiB), ${d.held} already here. Restore it on that commit: deploy it, then restore-all ${resolve(b)}`,
      );
    } else if (cmd === "verify" && a !== undefined) {
      const p = await verifyExport(resolve(a));
      log(p.length > 0 ? p.join("\n") : "whole");
      if (p.length > 0) process.exit(1);
    } else
      die(
        "usage: backup export <owner/name> <dir> | restore <dir> <owner/name> | backup <dir> | restore-all <dir> [--only <login|owner/name>,…] [--publish] | publish <dir> --only <login|owner/name>,… | accounts <file> | verify <dir> | upload <dir> <host> [sha] | download <host> <dir> [backups/<stamp>-<sha12>] | pitr <repo|account> <name> --at <time> | --bookmark <b>",
      );
  } catch (e) {
    die((e as Error).message);
  }
}
