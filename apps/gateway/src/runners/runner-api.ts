// The runner protocol (program projects/runner/notebooks/server.md), `/api/runner/…`, called by a
// registered runner with its credential (`Authorization: Bearer ghn_…`). Pull, never listen:
//
//   GET  /api/runner                         → the runner, as githost has it
//   POST /api/runner/jobs/take {wait}        → {job} or {job: null} after waiting ≤ 50 s; leased
//   POST /api/runner/jobs/:id/ack {ok, …}    → {job, sessions}: what the answer moved
//   POST /api/runner/sessions/:id/state {state: running|asleep}
//   POST /api/runner/report {sessions, folders, disk_free} → {stop, unknown}
//   POST /api/runner/sessions/:id/token      → {token, expires_at (unix s)}: an hour long;
//                                              409 once the session has ended
//   PUT  /api/runner/sessions/:id/transcript?offset=N[&final=1]  (raw bytes, ≤ 4 MiB)
//        → {bytes, final}; 409 {have} when offset isn't where it ends; 409 {final: true} once closed
//
// Every request: the owner's Account DO (verifyRunner, the credential's one check) and the
// runner's queue, one call each: 2 subrequests, whatever the runner holds. A transcript append
// adds the agent's Account DO twice (check, then record) and one R2 put: 5.
import {
  json,
  runnerQueueStub,
  sha256Hex,
  type Env,
  accountStubByLogin,
} from "../env";
import { limitIp } from "../auth/authorize";
import { MAX_PIECE } from "./transcripts-sql";
import {
  type JobResult,
  type KeptWork,
  type Report,
  REPORT_MAX_FOLDERS,
  REPORT_MAX_SESSIONS,
  type RunnerCaller,
  runnerTokenOwner,
  WAIT_MAX_S,
} from "./runners";

export const RUNNER_API = "/api/runner";

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (status: number, message: string): never => {
  throw new Refused(status, message);
};

async function caller(req: Request, env: Env): Promise<RunnerCaller> {
  const token = /^(?:Bearer|token) (.+)$/i
    .exec(req.headers.get("authorization") ?? "")?.[1]
    ?.trim();
  const owner = token !== undefined ? runnerTokenOwner(token) : null;
  if (token === undefined || owner === null)
    return refuse(401, "a runner credential is required");
  const v = await accountStubByLogin(env, owner).verifyRunner(
    await sha256Hex(token),
  );
  if (v !== null) return v;
  // A credential that doesn't verify charges its IP, as everywhere (auth/authorize.ts): past the
  // limit, 429 (one call more, only on a failure).
  const ip = req.headers.get("cf-connecting-ip") ?? "";
  if (ip !== "" && !(await limitIp(env, ip)))
    return refuse(429, "too many bad runner credentials from this address");
  return refuse(401, "bad runner credential");
}

async function bodyOf(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return refuse(400, "body must be JSON");
  }
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : refuse(400, "body must be a JSON object");
}

const str = (v: unknown, max = 200): string | undefined =>
  typeof v === "string" && v.length <= max ? v : undefined;

/** A job's answer, checked: only what the protocol names crosses into storage. */
function resultOf(b: Record<string, unknown>): JobResult {
  if (typeof b.ok !== "boolean")
    return refuse(422, "ok is required: true or false");
  const r: {
    ok: boolean;
    native_id?: string;
    workdir?: string;
    error?: string;
    resumed?: boolean;
    why?: string;
    kept?: KeptWork[];
    swept?: { pid: number; command: string }[];
    reclaimed?: { bytes: number; path: string };
  } = { ok: b.ok };
  const nativeId = str(b.native_id);
  if (nativeId !== undefined) r.native_id = nativeId;
  const workdir = str(b.workdir, 1000);
  if (workdir !== undefined) r.workdir = workdir;
  const error = str(b.error, 2000);
  if (error !== undefined) r.error = error;
  if (typeof b.resumed === "boolean") r.resumed = b.resumed;
  const why = str(b.why, 500);
  if (why !== undefined) r.why = why;
  if (Array.isArray(b.kept))
    r.kept = b.kept.slice(0, 50).flatMap((k: unknown) => {
      if (typeof k !== "object" || k === null) return [];
      const o = k as Record<string, unknown>;
      const repo = str(o.repo, 300);
      if (repo === undefined) return [];
      const ref = str(o.ref, 300);
      const sha = str(o.sha, 64);
      const result =
        o.result === "nothing" ||
        o.result === "skipped" ||
        o.result === "failed"
          ? o.result
          : undefined;
      const notes = Array.isArray(o.notes)
        ? o.notes
            .slice(0, 3)
            .flatMap((n: unknown) =>
              typeof n === "string" ? [n.slice(0, 300)] : [],
            )
        : [];
      const kept: KeptWork = {
        repo,
        ...(ref !== undefined && sha !== undefined ? { ref, sha } : {}),
        ...(result !== undefined ? { result } : {}),
        ...(notes.length > 0 ? { notes } : {}),
      };
      return [kept];
    });
  if (Array.isArray(b.swept))
    r.swept = b.swept.slice(0, 50).flatMap((k: unknown) => {
      if (typeof k !== "object" || k === null) return [];
      const o = k as Record<string, unknown>;
      const command = str(o.command, 500);
      return typeof o.pid === "number" && command !== undefined
        ? [{ pid: o.pid, command }]
        : [];
    });
  if (typeof b.reclaimed === "object" && b.reclaimed !== null) {
    const o = b.reclaimed as Record<string, unknown>;
    const path = str(o.path, 1000);
    if (typeof o.bytes === "number" && path !== undefined)
      r.reclaimed = { bytes: o.bytes, path };
  }
  return r;
}

function reportOf(b: Record<string, unknown>): Report {
  const sessions = Array.isArray(b.sessions) ? b.sessions : [];
  const folders = Array.isArray(b.folders) ? b.folders : [];
  if (
    sessions.length > REPORT_MAX_SESSIONS ||
    folders.length > REPORT_MAX_FOLDERS
  )
    return refuse(
      413,
      `a report carries at most ${REPORT_MAX_SESSIONS} sessions and ${REPORT_MAX_FOLDERS} folders`,
    );
  return {
    sessions: sessions.map((s: unknown) => {
      const o = (typeof s === "object" && s !== null ? s : {}) as Record<
        string,
        unknown
      >;
      const session = str(o.session, 64);
      const agent = str(o.agent, 100);
      const state = o.state;
      if (
        session === undefined ||
        agent === undefined ||
        (state !== "running" && state !== "asleep" && state !== "ended")
      )
        return refuse(
          422,
          'each session is {"session", "agent", "state": "running" | "asleep" | "ended", "native_id"?, "why"?}',
        );
      const nativeId = str(o.native_id);
      const why = str(o.why, 500);
      return {
        session,
        agent,
        state,
        ...(nativeId !== undefined ? { native_id: nativeId } : {}),
        ...(why !== undefined ? { why } : {}),
      };
    }),
    folders: folders.map((f: unknown) => {
      const o = (typeof f === "object" && f !== null ? f : {}) as Record<
        string,
        unknown
      >;
      const agent = str(o.agent, 100);
      if (agent === undefined || typeof o.bytes !== "number" || o.bytes < 0)
        return refuse(422, 'each folder is {"agent", "bytes"}');
      return { agent, bytes: o.bytes };
    }),
    ...(typeof b.disk_free === "number" ? { disk_free: b.disk_free } : {}),
  };
}

async function handle(req: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname
    .slice(RUNNER_API.length)
    .split("/")
    .filter((p) => p !== "");
  const m = req.method;
  const who = await caller(req, env);
  const queue = runnerQueueStub(env, who.runner);
  if (parts.length === 0 && m === "GET") {
    const v = await queue.view(0);
    if (v === null) return refuse(404, "no such runner");
    return json({
      id: v.runner.id,
      name: v.runner.name,
      kind: v.runner.kind,
      capacity: v.runner.capacity,
      owner: { login: who.owner.login, type: who.owner.type },
      sessions: v.sessions.map((s) => ({
        session: s.id,
        agent: s.agent,
        state: s.state,
        native_id: s.nativeId,
      })),
    });
  }
  if (
    m === "PUT" &&
    parts[0] === "sessions" &&
    parts[2] === "transcript" &&
    parts.length === 3
  )
    return transcript(req, env, url, who, parts[1] ?? "");
  if (m !== "POST") return refuse(404, "Not Found");
  if (parts[0] === "jobs" && parts[1] === "take" && parts.length === 2) {
    const b = await bodyOf(req);
    const wait = b.wait ?? 0;
    if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0)
      return refuse(
        422,
        `wait must be a number of seconds, 0 to ${WAIT_MAX_S}`,
      );
    return json(await queue.take(wait));
  }
  if (parts[0] === "jobs" && parts[2] === "ack" && parts.length === 3) {
    const id = parts[1] ?? "";
    if (!/^[0-9a-f]{16}$/.test(id)) return refuse(404, "no such job");
    const out = await queue.ack(id, resultOf(await bodyOf(req)));
    if (out === null) return refuse(404, "no such job");
    return json({
      job: { id: out.job.id, kind: out.job.kind, state: out.job.state },
      sessions: out.moved.map((s) => ({ session: s.id, state: s.state })),
    });
  }
  if (parts[0] === "sessions" && parts[2] === "state" && parts.length === 3) {
    const b = await bodyOf(req);
    if (b.state !== "running" && b.state !== "asleep")
      return refuse(422, 'state must be "running" or "asleep"');
    const out = await queue.state(parts[1] ?? "", b.state);
    if (!out.found) return refuse(404, "no such session on this runner");
    return json({ session: parts[1], moved: out.moved !== undefined });
  }
  if (parts[0] === "sessions" && parts[2] === "token" && parts.length === 3) {
    const session = parts[1] ?? "";
    const agentLogin = await queue.sessionAgent(session);
    if (agentLogin === undefined)
      return refuse(404, "no such session on this runner");
    const t = await accountStubByLogin(env, agentLogin).sessionToken(
      session,
      who.runner,
    );
    if ("refused" in t)
      return t.refused === "ended"
        ? refuse(409, "the session has ended")
        : refuse(404, "no such session on this runner");
    return json({
      token: t.token,
      // Unix seconds, as githostd reads it.
      expires_at: Math.floor(t.expiresAt / 1000),
    });
  }
  if (parts[0] === "report" && parts.length === 1) {
    const out = await queue.report(reportOf(await bodyOf(req)));
    return json(out.answer);
  }
  return refuse(404, "Not Found");
}

/** An append to a session's transcript: checked where it ends, put in R2, then recorded. */
async function transcript(
  req: Request,
  env: Env,
  url: URL,
  who: RunnerCaller,
  session: string,
): Promise<Response> {
  const offsetText = url.searchParams.get("offset") ?? "";
  const start = /^\d{1,15}$/.test(offsetText) ? Number(offsetText) : NaN;
  if (!Number.isSafeInteger(start))
    return refuse(422, "offset is required: the byte the append starts at");
  const final = url.searchParams.get("final") === "1";
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_PIECE)
    return refuse(413, `an append is at most ${MAX_PIECE} bytes`);
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > MAX_PIECE)
    return refuse(413, `an append is at most ${MAX_PIECE} bytes`);
  const agentLogin = await runnerQueueStub(env, who.runner).sessionAgent(
    session,
  );
  if (agentLogin === undefined)
    return refuse(404, "no such session on this runner");
  const agent = accountStubByLogin(env, agentLogin);
  const answer = (r: { have: number } | { refused: string }): Response =>
    "have" in r
      ? json({ error: "the transcript doesn't end there", have: r.have }, 409)
      : r.refused === "closed"
        ? json({ error: "the transcript is closed", final: true }, 409)
        : r.refused === "too-big"
          ? refuse(413, "the transcript is as long as it may be")
          : refuse(404, "no such session on this runner");
  const c = await agent.transcriptCheck(
    session,
    who.runner,
    start,
    bytes.byteLength,
  );
  if (!("key" in c)) return answer(c);
  if (bytes.byteLength > 0)
    await env.packs.put(c.key, bytes, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  const r = await agent.transcriptAppend(
    session,
    start,
    bytes.byteLength,
    final,
  );
  return "bytes" in r ? json(r) : answer(r);
}

/** `/api/runner/…`: the runner protocol. Errors are `{"error"}` with their status. */
export async function runnerApi(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  try {
    return await handle(req, env, url);
  } catch (e) {
    if (e instanceof Refused) return json({ error: e.message }, e.status);
    throw e;
  }
}

export const isRunnerApi = (path: string) =>
  path === RUNNER_API || path.startsWith(`${RUNNER_API}/`);
