// The runner protocol at api, `/api/runner/…` (docs/api/runners.md; the gateway's
// runners/runner-api.ts), called by a registered runner with its credential (`Authorization: Bearer
// ghn_…`). Pull, never listen. The wire is main's exactly, snake_case included, because githostd
// speaks it (crates/githostd/src/api.rs):
//
//   GET  /api/runner                         → the runner, as githost has it
//   DELETE /api/runner                       → 204: the computer removes itself (githostd's `leave`); then its credential is the one 401
//   GET  /api/runner/channel (WebSocket)     → a computer's jobs pushed down it, {"kind":"job","job"}; "ping" → "pong"
//   POST /api/runner/jobs/take {wait}        → {job} or {job: null} after waiting ≤ 50 s; leased (a container's)
//   POST /api/runner/jobs/:id/ack {ok, …}    → {job}
//   POST /api/runner/sessions/:id/state {state: running|asleep, why?, until?}   why: its last turn failed
//                                                                  until: asleep on a Claude limit till then (ms)
//   POST /api/runner/report {sessions, folders, disk_free, budgets, conditions} → {stop, unknown}
//   POST /api/runner/sessions/:id/token      → {token, expires_at (unix s)}; 409 once it has ended
//   PUT  /api/runner/sessions/:id/transcript?offset=N[&final=1]  (raw bytes, ≤ 4 MiB)
//        → {bytes, final}; 409 {have} when offset isn't where it ends; 409 {final: true} once closed
//   POST /api/runner/claude                  → may this container's agent call Claude, and with what key
//   POST /api/runner/claude/used {agent, call, at, usage} → what one of its calls used: its spend
//   POST /api/runner/ended {cut?, ran_start?, ran_from?, ran_to?} → {}: this container is gone, and the rest of its run (ms)
//   POST /api/runner/ran {ran_start, ran_from, ran_to} → {}: a running container's minutes so far
//
// A container githost runs an agent in has no credential. The engine Worker stands between it and here
// (apps/engine/src/agent-egress.ts) and signs a claim for each call it passes on, naming the agent, with
// the owner's id in OWNER_HEADER: auth's POST /runner/container at that owner turns it into the same
// seal. The header grants nothing: another account has no container for that agent. `claude`,
// `claude/used` and `ended` are the engine's alone: the first's answer holds the key sealed to the
// engine, the second is the agent's spend, and the last starts the container again.
//
// Every request first turns the credential into the runner's seal at its owner's Account (auth's
// POST /runner/verify, 1): the credential's tail names the owner, its hash a runner there not
// removed, and the owner a person or org not revoked or retired; anything else is the one 401. A
// credential that doesn't verify charges its address (AnonLimiter's verify key, as caller-ops.ts
// charges one): past the limit, 429. The seal then goes to the runner's RunnerQueue, which checks it
// names this runner and its owner and that the queue isn't revoked, and acts only on this runner's
// jobs and sessions; a session's token and transcript go to the agent's Account with the same seal,
// which checks the session is on this runner.
//
// A computer removes itself (DELETE /api/runner) as its owner's removal does (rest/runners-ops.ts
// `remove`): auth's POST /runner/leave at its owner revokes the row the credential's hash finds, then
// its RunnerQueue is revoked on the seal verify answered, so it takes nothing more. No runner id is
// read from the request. A container is its agent's and isn't removed: 404.
//
// Subrequests, each bounded by construction: verify 1 (and the limiter 1 on a failure); view 1 + the
// directory's names 1, and for a container its agent's Account 1; ack, state, report and ended 1; token and transcript 1 + the agent's Account 1; leave 1 + the queue's revoke 1, or the limiter 1 when auth refuses it. A
// take is 1, and when it finds nothing and the runner waits, the queue's channel 1 and at most
// TAKE_RETRIES takes more, each after the channel says something is ready: 6 at most, however long
// the wait.
import * as SecretsOps from "./secrets-ops.ts";
import type * as Claude from "@githost/auth/claude";
import * as ClaudeClient from "@githost/auth/claude-client";
import * as CodespacesClaudeClient from "@githost/repo/codespaces-claude-client";
import * as RunnerClient from "@githost/auth/runner-client";
import * as SessionClient from "@githost/auth/session-client";
import * as Credential from "@githost/auth/credential";
import { namedByIds, reads } from "@githost/directory/read";
import { ranOnOf } from "@githost/lib/agent-model";
import { HttpError } from "@githost/lib/http-error";
import { chargeVerify } from "@githost/lib/shed";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { notForAgent } from "@githost/lib/secret-names";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as RunnerQueue from "@githost/repo/runner-queue";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";

/** The longest a take waits for a job, seconds (main's WAIT_MAX_S). */
const WAIT_MAX_S = 50;
/** Takes after the first, each when the channel says a job is ready; past them, null. */
const TAKE_RETRIES = 4;
/** An append's most bytes (auth's Transcript.MAX_PIECE, which checks it again). */
const MAX_PIECE = 4 * 1024 * 1024;

/** Whose container an engine's claim is for: the account's id. */
const OWNER_HEADER = "x-githost-owner";
/** A claim, where a runner's credential would be (lib's claims.ts). */
const CLAIM = /^v\d+\./;

/** A runner call: the request and api's bindings. */
interface ProtocolCall {
  readonly env: Bindings;
  readonly request: Request;
  readonly url: URL;
}

/** The runner the credential verified as, and its seal for the calls that follow. */
interface Verified {
  readonly seal: string;
  readonly runnerId: string;
  readonly ownerId: number;
}

/** A refusal in the protocol's shape: `{"error"}` with its status, as main answered. */
function refuse(status: number, message: string): HttpError {
  return new HttpError({ status, type: "runner", message });
}

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function credentialOf(call: ProtocolCall): string {
  const credential = /^(?:Bearer|token) (.+)$/i
    .exec(call.request.headers.get("authorization") ?? "")?.[1]
    ?.trim();
  if (credential === undefined || credential === "")
    throw refuse(401, "a runner credential is required");
  return credential;
}

/** The engine's claim for a container, and the account whose it is; undefined for anything else. */
function containerOf(
  call: ProtocolCall,
  credential: string,
):
  | {
      readonly access: {
        readonly AccountDomain: Bindings["AccountDomain"];
        readonly token: string;
      };
      readonly ref: { readonly accountId: number };
    }
  | undefined {
  const owner = call.request.headers.get(OWNER_HEADER) ?? "";
  return CLAIM.test(credential) && /^[1-9]\d{0,14}$/.test(owner)
    ? {
        access: { AccountDomain: call.env.AccountDomain, token: credential },
        ref: { accountId: Number(owner) },
      }
    : undefined;
}

/** A credential that doesn't verify charges its address, as everywhere: past the limit, 429. */
async function badCredential(call: ProtocolCall): Promise<HttpError> {
  const ip = call.request.headers.get("cf-connecting-ip");
  return (await chargeVerify(call.env.VerifyLimiter, ip))
    ? refuse(401, "bad runner credential")
    : refuse(429, "too many bad runner credentials from this address");
}

const isRefusedCredential = (error: unknown): boolean =>
  error instanceof HttpError && (error.status === 401 || error.status === 403);

/**
 * The message call the engine asks for ({call}), or null with no body: a container's start or a token
 * count.
 */
async function callOf(request: Request): Promise<Claude.Call | null> {
  const text = await request.text();
  if (text === "") return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw refuse(400, "The body isn't JSON");
  }
  const call: unknown = Reflect.get(Object(body), "call");
  // A body that names no call asks as an empty one does: the claim is checked at auth before
  // anything else, so a caller whose claim doesn't verify is refused and charged for that.
  if (call === undefined) return null;
  if (typeof call !== "string") throw refuse(400, "Expected {call}");
  return { call };
}

/** api's claim to an account's keys object, for Claude's two paths there (repo's codespaces-claude aspect). */
async function keysAccess(
  call: ProtocolCall,
): Promise<CodespacesClaudeClient.Access> {
  return {
    KeysDomain: call.env.KeysDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "codespaces-claude",
        acting: { kind: "anonymous" },
        rid: crypto.randomUUID(),
      },
      Date.now(),
    ),
  };
}

/**
 * POST /api/runner/claude: the engine's ask for a container's agent, on its claim and nothing else: auth's spend at
 * the owner (1), then the owner's own codespace secret, CLAUDE_CODE_OAUTH_TOKEN else ANTHROPIC_API_KEY, from the
 * owner's keys object (1), for the agent auth's answer names: asked on every call, so a rotation, or taking the agent
 * off the secret, applies at its next call. Until cs-2b, the old Claude key (or the operator's token) is the fallback
 * when the owner keeps neither. One that's kept but not for this agent is a refusal, never the fallback.
 */
async function claude(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const asked = await callOf(call.request);
  try {
    const spend = await ClaudeClient.spend(
      container.access,
      container.ref,
      asked,
    );
    if (!spend.may) return answer(spend);
    if (spend.ownerId !== container.ref.accountId)
      throw refuse(404, "Not Found");
    const { noKey, agentId, ...may } = spend;
    const secret = await CodespacesClaudeClient.runtime(
      await keysAccess(call),
      container.ref,
      { agentId },
    );
    if (secret.runtime !== null)
      return answer({
        ...may,
        box: secret.runtime.box,
        name: secret.runtime.name,
      });
    if (secret.notChosen !== undefined)
      return answer({
        may: false,
        why: "no-key",
        message: notForAgent(secret.notChosen),
      });
    if (noKey !== undefined)
      return answer({ may: false, why: "no-key", message: noKey });
    return answer(may);
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/** A container start's id, as the engine made it. */
function bootIn(body: Record<string, unknown>): string {
  const boot = body["boot"];
  if (typeof boot !== "string" || !/^[0-9a-f-]{36}$/.test(boot))
    throw refuse(400, "boot: the container start's id");
  return boot;
}

function generationIn(body: Record<string, unknown>): number {
  const g = body["generation"];
  if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 1)
    throw refuse(400, "generation: the lease's");
  return g;
}

function boxIn(body: Record<string, unknown>): string {
  const box = body["box"];
  if (typeof box !== "string" || box === "" || box.length > 65_536)
    throw refuse(400, "box: sealed by the engine");
  return box;
}

function expiresAtIn(body: Record<string, unknown>): number {
  const at = body["expiresAt"];
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 1)
    throw refuse(400, "expiresAt: when the pair expires, ms");
  return at;
}

/**
 * The Remote Control login for a container's agent, on the engine's claim for that container alone (program
 * projects/keys/notebooks/codespace-secrets.md, "The login"). Each is auth's standing at the owner (1: the agent may
 * hold its person's login, and who that person is) then one call to that person's keys object (1), where the login
 * is their REMOTE_CONTROL_CREDENTIALS_JSON and its lease is kept. An agent that may not hold it loses any lease it
 * had there instead. Every box is sealed to the engine; nothing here opens one.
 *
 * The one-time carry of the login auth's old store holds (lead's live session's): when the person keeps no login yet
 * and the old store does, the answer is `carry`, and the engine asks for the old box (`carry`), re-seals it to the
 * person's secret and sends it back (`carried`): auth's standing again (1), the keys object's carry (1), and the
 * old row forgotten (1).
 */
async function claudeLogin(
  call: ProtocolCall,
  action: "ask" | "put" | "renew" | "release" | "carry" | "carried",
): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { access, ref } = container;
  const body = await bodyOf(call.request);
  const boot = bootIn(body);
  try {
    const carrying = action === "carry" || action === "carried";
    const stands = await ClaudeClient.loginStanding(access, ref, {
      carry: carrying,
      boot,
    });
    const keys = await keysAccess(call);
    if (!stands.may) {
      if (stands.agent !== null)
        await CodespacesClaudeClient.refuse(
          keys,
          { accountId: stands.agent.personId },
          { agentId: stands.agent.agentId },
        );
      return answer({ kind: "refused" });
    }
    const { agentId, personId } = stands;
    const person = { accountId: personId };
    switch (action) {
      case "ask": {
        const given = await CodespacesClaudeClient.ask(keys, person, {
          agentId,
          boot,
        });
        if (given.kind === "none")
          return answer({ kind: stands.old ? "carry" : "refused" });
        return answer({ ...given, personId });
      }
      case "put":
      case "renew": {
        const held = await CodespacesClaudeClient.hold(keys, person, {
          agentId,
          boot,
          generation: generationIn(body),
          put:
            action === "put"
              ? { box: boxIn(body), expiresAt: expiresAtIn(body) }
              : null,
        });
        if (held.again === true)
          console.log(
            JSON.stringify({
              event: "claude-login-again",
              agentId,
              personId,
            }),
          );
        if (held.kind === "gone" && stands.old)
          return answer({ kind: "carry" });
        const { again: _, ...told } = held;
        return answer({ ...told, personId });
      }
      case "release":
        await CodespacesClaudeClient.release(keys, person, { agentId, boot });
        return new Response(null, { status: 204 });
      case "carry":
        if (stands.carry === null) return answer({ kind: "refused" });
        return answer({
          kind: "carry",
          personId,
          box: stands.carry.box,
          expiresAt: stands.carry.expiresAt,
        });
      case "carried": {
        if (stands.carry === null) return answer({ kind: "refused" });
        const done = await CodespacesClaudeClient.carry(keys, person, {
          box: boxIn(body),
          expiresAt: stands.carry.expiresAt,
          generation: stands.carry.generation,
          by: personId,
          holder: stands.carry.holder,
        });
        await ClaudeClient.forgetOldLogin(access, ref);
        console.log(
          JSON.stringify({
            event: "claude-login-carry",
            carried: done.carried,
            agentId,
            personId,
            lease: stands.carry.holder !== null,
          }),
        );
        return answer({ kind: "carried", carried: done.carried });
      }
    }
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/secrets: the codespace secrets a container's start gets (secrets-ops.ts), on the engine's
 * claim for that container alone. Answered no-store: boxes only the engine opens.
 */
async function secrets(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  await call.request.body?.cancel();
  try {
    const response = answer(
      await SecretsOps.startSecrets({ env: call.env, ...container }),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/secrets/use {secret}: the key door's ask for one use of a held-back codespace secret
 * (secrets-ops.ts useSecret), on the engine's claim for that container alone. Answered no-store: a box only the
 * engine opens, and a verdict that's true only now.
 */
async function secretUse(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { secret } = await bodyOf(call.request);
  if (typeof secret !== "string")
    throw refuse(400, "secret: the stand-in's id, <scope>:<NAME>");
  try {
    const response = answer(
      await SecretsOps.useSecret({ env: call.env, ...container }, { secret }),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/claude/used: the engine's count of what one call of a container's agent to Claude
 * used, read from Claude's answer: that agent's spend, at its own Account (auth's POST /usage/claude),
 * on the engine's claim for that container alone.
 */
async function claudeUsed(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { agent, ...used } = await bodyOf(call.request);
  if (typeof agent !== "number" || !Number.isSafeInteger(agent) || agent < 1)
    throw refuse(400, "agent: the container's agent's id");
  try {
    return answer(
      await SessionClient.claudeUsed(
        container.access,
        { accountId: agent },
        used,
      ),
    );
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/** The credential to the runner's seal; 401 for none or a bad one, 429 when its address is over. */
async function verify(call: ProtocolCall): Promise<Verified> {
  const credential = credentialOf(call);
  const container = containerOf(call, credential);
  if (container !== undefined) {
    try {
      const v = await RunnerClient.verifyContainer(
        container.access,
        container.ref,
      );
      return { seal: v.seal, runnerId: v.runner, ownerId: v.ownerId };
    } catch (error) {
      if (isRefusedCredential(error)) throw await badCredential(call);
      throw error;
    }
  }
  const parsed = Credential.parse(credential);
  if (parsed !== undefined && parsed.kind === "n") {
    try {
      const v = await RunnerClient.verifyRunner(
        { AccountDomain: call.env.AccountDomain, token: credential },
        { accountId: parsed.accountId },
      );
      return { seal: v.seal, runnerId: v.runner, ownerId: v.ownerId };
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
    }
  }
  throw await badCredential(call);
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw refuse(400, "body must be JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw refuse(400, "body must be a JSON object");
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

const str = (v: unknown, max = 200): string | undefined =>
  typeof v === "string" && v.length <= max ? v : undefined;

function fieldsOf(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/**
 * The repository a kept entry's work went to, `owner/name`, from the URL the runner pushed to
 * (`https://<host>/<owner>/<name>.git`): githostd sends it, and the session's record links the branch
 * there. RunnerQueue checks the name's shape.
 */
function repositoryOf(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const path = new URL(url).pathname
    .replace(/^\/+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "");
  return path.includes("/") ? path : undefined;
}

/** A job's answer, checked as main checked it: only what the protocol names crosses into storage. */
function resultOf(b: Record<string, unknown>): RunnerQueue.JobResult {
  if (typeof b["ok"] !== "boolean")
    throw refuse(422, "ok is required: true or false");
  const kept = Array.isArray(b["kept"])
    ? b["kept"].slice(0, 50).flatMap((k: unknown) => {
        const o = fieldsOf(k);
        const repo = str(o["repo"], 300);
        if (repo === undefined) return [];
        const repository = repositoryOf(str(o["url"], 500));
        const ref = str(o["ref"], 300);
        const sha = str(o["sha"], 64);
        const r = o["result"];
        const result: RunnerQueue.KeptWork["result"] =
          r === "nothing" || r === "skipped" || r === "failed" ? r : undefined;
        const notes = Array.isArray(o["notes"])
          ? o["notes"]
              .slice(0, 3)
              .flatMap((n: unknown) =>
                typeof n === "string" ? [n.slice(0, 300)] : [],
              )
          : [];
        return [
          {
            repo,
            ...(repository !== undefined ? { repository } : {}),
            ...(ref !== undefined && sha !== undefined ? { ref, sha } : {}),
            ...(result !== undefined ? { result } : {}),
            ...(notes.length > 0 ? { notes } : {}),
          },
        ];
      })
    : undefined;
  const swept = Array.isArray(b["swept"])
    ? b["swept"].slice(0, 50).flatMap((k: unknown) => {
        const o = fieldsOf(k);
        const command = str(o["command"], 500);
        const pid = o["pid"];
        return typeof pid === "number" && command !== undefined
          ? [{ pid, command }]
          : [];
      })
    : undefined;
  const rec = fieldsOf(b["reclaimed"]);
  const path = str(rec["path"], 1000);
  const bytes = rec["bytes"];
  const reclaimed =
    typeof bytes === "number" && path !== undefined
      ? { bytes, path }
      : undefined;
  const resumed = b["resumed"];
  return {
    ok: b["ok"],
    native_id: str(b["native_id"]),
    workdir: str(b["workdir"], 1000),
    remote_control_url: linkOf(b["remote_control_url"]),
    error: str(b["error"], 2000),
    resumed: typeof resumed === "boolean" ? resumed : undefined,
    why: str(b["why"], 500),
    kept,
    swept,
    reclaimed,
  };
}

/** A session's Remote Control link, or undefined for none or anything that isn't one (dropped, never refused). */
const linkOf = (value: unknown): string | undefined =>
  RunnerQueueClient.isRemoteControlUrl(value) ? value : undefined;

/** A report, checked as main checked it: 413 past the caps, 422 for a session or folder misshapen. */
function reportOf(b: Record<string, unknown>): RunnerQueue.Report {
  const sessions = Array.isArray(b["sessions"]) ? b["sessions"] : [];
  const folders = Array.isArray(b["folders"]) ? b["folders"] : [];
  if (
    sessions.length > RunnerQueueClient.REPORT_MAX_SESSIONS ||
    folders.length > RunnerQueueClient.REPORT_MAX_FOLDERS
  )
    throw refuse(
      413,
      `a report carries at most ${String(RunnerQueueClient.REPORT_MAX_SESSIONS)} sessions and ${String(RunnerQueueClient.REPORT_MAX_FOLDERS)} folders`,
    );
  const diskFree = b["disk_free"];
  return {
    sessions: sessions.map((s: unknown) => {
      const o = fieldsOf(s);
      const session = str(o["session"], 64);
      const agent = str(o["agent"], 100);
      const state = o["state"];
      if (
        session === undefined ||
        agent === undefined ||
        (state !== "running" && state !== "asleep" && state !== "ended")
      )
        throw refuse(
          422,
          'each session is {"session", "agent", "state": "running" | "asleep" | "ended", "native_id"?, "why"?}',
        );
      return {
        session,
        agent,
        state,
        native_id: str(o["native_id"]),
        remote_control_url: linkOf(o["remote_control_url"]),
        ran: ranOnOf(o["ran"]),
        why: str(o["why"], 500),
      };
    }),
    folders: folders.map((f: unknown) => {
      const o = fieldsOf(f);
      const agent = str(o["agent"], 100);
      const bytes = o["bytes"];
      if (agent === undefined || typeof bytes !== "number" || bytes < 0)
        throw refuse(422, 'each folder is {"agent", "bytes"}');
      return { agent, bytes };
    }),
    disk_free: typeof diskFree === "number" ? diskFree : undefined,
    budgets: b["budgets"] === true,
    // What stands on the computer (its queue keeps the first few, each cut to a sentence).
    conditions: Array.isArray(b["conditions"])
      ? b["conditions"].filter((c): c is string => typeof c === "string")
      : [],
  };
}

const queueAccess = (
  call: ProtocolCall,
  who: Verified,
): RunnerQueue.DomainAccess => ({
  RunnerQueueDomain: call.env.RunnerQueueDomain,
  token: who.seal,
});

/** The later of a runner's last report and its last ask for work, ms; null when neither is known. */
function lastHeard(
  seenAt: number | null,
  askedAt: number | null,
): number | null {
  const heard = Math.max(seenAt ?? 0, askedAt ?? 0);
  return heard > 0 ? heard : null;
}

/** GET /api/runner: the runner and its live sessions, each agent by its login. */
async function view(call: ProtocolCall, who: Verified): Promise<Response> {
  const v = await RunnerQueueClient.view(queueAccess(call, who), {
    runnerId: who.runnerId,
  });
  const named = await namedByIds(reads(call.env.directory), [
    v.runner.ownerId,
    ...v.sessions.map((s) => s.agentId),
  ]);
  const owner = named.accounts.get(v.runner.ownerId);
  const { agentId } = v.runner;
  const ends =
    agentId === null
      ? undefined
      : await SessionClient.getEnds(
          { AccountDomain: call.env.AccountDomain, token: who.seal },
          { accountId: agentId },
        );
  return answer({
    id: v.runner.runnerId,
    name: v.runner.name,
    kind: v.runner.kind,
    capacity: v.runner.capacity,
    owner: { login: owner?.login ?? "", type: v.runner.ownerType },
    mcp_url: `${call.env.MCP_ORIGIN.trim().replace(/\/+$/, "")}/mcp`,
    sessions: v.sessions.map((s) => ({
      session: s.id,
      agent: named.agents.get(s.agentId)?.login ?? "",
      state: s.state,
      native_id: s.nativeId,
    })),
    open_jobs: v.openJobs,
    // When it was last heard from (ms), reporting or asking for work: the engine ends a container
    // whose githostd has gone silent. Asking counts too, so a report path failing on githost's side
    // doesn't make a live githostd look dead.
    seen_at: lastHeard(v.runner.seenAt, v.askedAt),
    // When it last asked for work (ms), alone: githostd's main loop asks every 25 s or so and never
    // waits on a save, a clone or a job, which a report can. Its silence with work open is a dead one.
    asked_at: v.askedAt,
    // A computer's: whether its socket is open and heard now, and when and how it last left
    // ("shutdown" or "failed"; MECHANISMS.md §8). A container's online is false: it takes over HTTP.
    online: v.online,
    left_at: v.runner.leftAt,
    left_how: v.runner.leftHow,
    // A container's one agent, for the engine, which ends the container (its container-life.ts).
    ...(ends === undefined
      ? {}
      : {
          ends: {
            revoked_at: ends.revokedAt,
            retired_at: ends.retiredAt,
            stopped_at: ends.stoppedAt,
            spent_at: ends.spentAt,
          },
        }),
  });
}

/**
 * Wait on the queue's channel until it says a job is ready or `ms` pass: true when it said so. The
 * socket is closed either way. A queue that answers no socket (a fake, a runtime without one) waits
 * nothing: the take answers null and the runner asks again.
 */
async function readyWithin(
  call: ProtocolCall,
  who: Verified,
  ms: number,
  socket: { current: WebSocket | null },
): Promise<boolean> {
  if (socket.current === null) {
    const stub = call.env.RunnerQueueDomain.getByName(
      RunnerQueueClient.objectName({ runnerId: who.runnerId }),
    );
    const r = await stub.fetch("https://runner-queue.local/channel", {
      headers: { ...formatAuthorization(who.seal), Upgrade: "websocket" },
    });
    const ws = r.webSocket;
    if (r.status !== 101 || ws === null) return false;
    ws.accept();
    socket.current = ws;
  }
  const ws = socket.current;
  return await new Promise<boolean>((resolve) => {
    const done = (ready: boolean): void => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      resolve(ready);
    };
    const onMessage = (): void => done(true);
    const onClose = (): void => done(false);
    const timer = setTimeout(() => done(false), ms);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
  });
}

/** POST /api/runner/jobs/take {wait}: the next job, leased, or null after waiting up to `wait` s. */
async function take(call: ProtocolCall, who: Verified): Promise<Response> {
  const b = await bodyOf(call.request);
  const wait = b["wait"] ?? 0;
  if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0)
    throw refuse(
      422,
      `wait must be a number of seconds, 0 to ${String(WAIT_MAX_S)}`,
    );
  // The container's size, as githostd says it (GITHOST_SIZE): passed on as it is, and judged there.
  const said = b["size"];
  const size = typeof said === "string" && said.length <= 32 ? said : undefined;
  const access = queueAccess(call, who);
  const ref = { runnerId: who.runnerId };
  const first = await RunnerQueueClient.take(access, ref, size);
  if (first.job !== null || wait === 0) return answer(first);
  const until = Date.now() + Math.min(wait, WAIT_MAX_S) * 1000;
  const socket: { current: WebSocket | null } = { current: null };
  try {
    for (let i = 0; i < TAKE_RETRIES; i++) {
      const left = until - Date.now();
      if (left <= 0) break;
      if (!(await readyWithin(call, who, left, socket))) break;
      const next = await RunnerQueueClient.take(access, ref, size);
      if (next.job !== null) return answer(next);
    }
  } finally {
    socket.current?.close(1000, "taken");
  }
  return answer({ job: null });
}

/**
 * GET /api/runner/channel: a computer's own socket (MECHANISMS.md §8), passed through to its queue's
 * `GET /socket` as it comes. Its jobs are pushed down it, so it never polls; its open socket is its
 * being online, and its close or silence is how githost sees it gone. A Hibernatable WebSocket at the
 * queue: this invocation ends once the socket is handed over. A container takes over HTTP (409).
 */
async function channel(call: ProtocolCall, who: Verified): Promise<Response> {
  if (call.request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    throw refuse(426, "the channel is a WebSocket: send Upgrade: websocket");
  const stub = call.env.RunnerQueueDomain.getByName(
    RunnerQueueClient.objectName({ runnerId: who.runnerId }),
  );
  const r = await stub.fetch("https://runner-queue.local/socket", {
    headers: { ...formatAuthorization(who.seal), Upgrade: "websocket" },
  });
  if (r.status === 101 && r.webSocket !== null) return r;
  const body = await r.json<unknown>().catch((): unknown => null);
  const message: unknown = Reflect.get(Object(body), "message");
  throw refuse(
    r.status === 101 ? 502 : r.status,
    typeof message === "string" ? message : "the channel couldn't be opened",
  );
}

/** POST /api/runner/jobs/:id/ack. */
async function ack(
  call: ProtocolCall,
  who: Verified,
  jobId: string,
): Promise<Response> {
  if (!/^[0-9a-f]{16}$/.test(jobId)) throw refuse(404, "no such job");
  const result = resultOf(await bodyOf(call.request));
  try {
    const out = await RunnerQueueClient.ack(
      queueAccess(call, who),
      { runnerId: who.runnerId },
      jobId,
      result,
    );
    return answer({
      job: { id: out.job.id, kind: out.job.kind, state: out.job.state },
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "no such job");
    throw error;
  }
}

/**
 * DELETE /api/runner: the computer removes itself, on its credential alone. auth's POST /runner/leave
 * at its owner (1) finds the runner by the credential, as verify does, and revokes it, recorded as
 * removed by itself; a refusal there (the runner removed since verify, or its owner) charges the
 * address as any bad credential does. Then the RunnerQueue verify named is revoked (1) on the runner's
 * seal, as the owner's removal revokes it.
 */
async function leave(call: ProtocolCall, who: Verified): Promise<Response> {
  try {
    await RunnerClient.leaveRunner(
      { AccountDomain: call.env.AccountDomain, token: credentialOf(call) },
      { accountId: who.ownerId },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401) throw error;
    throw await badCredential(call);
  }
  await RunnerQueueClient.revoke(queueAccess(call, who), {
    runnerId: who.runnerId,
  });
  return new Response(null, { status: 204 });
}

/** A runner's `until`, when it's a time: anything else is no wait, never a refused report. */
const untilOf = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** POST /api/runner/sessions/:id/state {state, why?, until?, cause?}. */
async function state(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const b = await bodyOf(call.request);
  const to = b["state"];
  if (to !== "running" && to !== "asleep")
    throw refuse(422, 'state must be "running" or "asleep"');
  try {
    await RunnerQueueClient.state(
      queueAccess(call, who),
      { runnerId: who.runnerId },
      session,
      {
        state: to,
        why: to === "asleep" ? str(b["why"], 500) : undefined,
        until: to === "asleep" ? untilOf(b["until"]) : undefined,
        machineStopped:
          to === "asleep" && b["cause"] === "machine-stopped"
            ? true
            : undefined,
      },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "no such session on this runner");
    throw error;
  }
  return answer({ session });
}

/** POST /api/runner/report. */
async function report(call: ProtocolCall, who: Verified): Promise<Response> {
  const body = reportOf(await bodyOf(call.request));
  const out = await RunnerQueueClient.report(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    body,
  );
  return answer({ stop: out.stop, unknown: out.unknown });
}

/** POST /api/runner/ended: the engine's word that a container is gone, on its claim and nothing else. */
async function ended(call: ProtocolCall, who: Verified): Promise<Response> {
  const b = await bodyOf(call.request);
  const ran = ranOf(b);
  await RunnerQueueClient.ended(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    { cut: str(b["cut"], 500), ...(ran === undefined ? {} : { ran }) },
  );
  return answer({});
}

/** When a container ran, for its minutes: passed on as said, and checked where they're charged. */
function ranOf(
  b: Record<string, unknown>,
): { start: number; from: number; to: number } | undefined {
  const from = b["ran_from"];
  const to = b["ran_to"];
  const start = b["ran_start"] ?? from;
  return typeof start === "number" &&
    typeof from === "number" &&
    typeof to === "number"
    ? { start, from, to }
    : undefined;
}

/** POST /api/runner/ran: a running container's minutes so far, on the engine's claim alone. */
async function ran(call: ProtocolCall, who: Verified): Promise<Response> {
  const r = ranOf(await bodyOf(call.request));
  if (r === undefined)
    throw refuse(400, "ran_start, ran_from and ran_to: times in ms");
  await RunnerQueueClient.ran(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    r,
  );
  return answer({});
}

/** The agent whose session it is on this runner; 404 when it isn't one of this runner's. */
async function agentOf(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<number> {
  try {
    const a = await RunnerQueueClient.agent(
      queueAccess(call, who),
      { runnerId: who.runnerId },
      session,
    );
    return a.agentId;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "no such session on this runner");
    throw error;
  }
}

/** POST /api/runner/sessions/:id/token: an hour-long token for a session on this runner. */
async function token(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const agentId = await agentOf(call, who, session);
  const t = await SessionClient.getSessionToken(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    { session },
  );
  if ("refused" in t)
    throw t.refused === "ended"
      ? refuse(409, "the session has ended")
      : refuse(404, "no such session on this runner");
  // Unix seconds, as githostd reads it.
  return answer({ token: t.token, expires_at: Math.floor(t.expiresAt / 1000) });
}

/** The request's bytes, at most MAX_PIECE: 413 past it, by Content-Length or as they arrive. */
async function bytesOf(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  const tooBig = (): HttpError =>
    refuse(413, `an append is at most ${String(MAX_PIECE)} bytes`);
  if (declared !== null && Number(declared) > MAX_PIECE) throw tooBig();
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    const value: unknown = read.value;
    if (!(value instanceof Uint8Array))
      throw refuse(422, "an append's body is bytes");
    length += value.byteLength;
    if (length > MAX_PIECE) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** PUT /api/runner/sessions/:id/transcript?offset=N[&final=1]: an append, at the transcript's end. */
async function transcript(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const offsetText = call.url.searchParams.get("offset") ?? "";
  if (!/^\d{1,15}$/.test(offsetText))
    throw refuse(422, "offset is required: the byte the append starts at");
  const final = call.url.searchParams.get("final") === "1";
  const bytes = await bytesOf(call.request);
  const agentId = await agentOf(call, who, session);
  const r = await SessionClient.appendTranscript(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    session,
    bytes,
    { start: Number(offsetText), final },
  );
  if ("bytes" in r) return answer({ bytes: r.bytes, final: r.final });
  if ("have" in r)
    return answer(
      { error: "the transcript doesn't end there", have: r.have },
      409,
    );
  if (r.refused === "closed")
    return answer({ error: "the transcript is closed", final: true }, 409);
  if (r.refused === "too-big")
    throw refuse(413, "the transcript is as long as it may be");
  throw refuse(404, "no such session on this runner");
}

async function dispatch(
  call: ProtocolCall,
  parts: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  if (parts.length === 1 && parts[0] === "claude" && m === "POST")
    return await claude(call);
  if (
    parts.length === 2 &&
    parts[0] === "claude" &&
    parts[1] === "used" &&
    m === "POST"
  )
    return await claudeUsed(call);
  if (parts.length === 1 && parts[0] === "secrets" && m === "POST")
    return await secrets(call);
  if (
    parts.length === 2 &&
    parts[0] === "secrets" &&
    parts[1] === "use" &&
    m === "POST"
  )
    return await secretUse(call);
  if (parts.length === 1 && parts[0] === "claude-login") {
    if (m === "POST") return await claudeLogin(call, "ask");
    if (m === "PUT") return await claudeLogin(call, "put");
  }
  if (
    parts.length === 2 &&
    parts[0] === "claude-login" &&
    parts[1] === "carry"
  ) {
    if (m === "POST") return await claudeLogin(call, "carry");
    if (m === "PUT") return await claudeLogin(call, "carried");
  }
  if (
    parts.length === 2 &&
    parts[0] === "claude-login" &&
    parts[1] === "lease"
  ) {
    if (m === "POST") return await claudeLogin(call, "renew");
    if (m === "DELETE") return await claudeLogin(call, "release");
  }
  const isEnded = parts.length === 1 && parts[0] === "ended" && m === "POST";
  const isRan = parts.length === 1 && parts[0] === "ran" && m === "POST";
  if ((isEnded || isRan) && containerOf(call, credentialOf(call)) === undefined)
    throw refuse(404, "Not Found");
  const isLeave = parts.length === 0 && m === "DELETE";
  if (isLeave && containerOf(call, credentialOf(call)) !== undefined)
    throw refuse(404, "Not Found");
  const who = await verify(call);
  if (isEnded) return await ended(call, who);
  if (isRan) return await ran(call, who);
  if (isLeave) return await leave(call, who);
  const [p0, p1, p2] = parts;
  if (parts.length === 0) {
    if (m === "GET") return await view(call, who);
    throw refuse(404, "Not Found");
  }
  if (parts.length === 1 && p0 === "channel" && m === "GET")
    return await channel(call, who);
  if (parts.length === 3 && p0 === "sessions" && p1 !== undefined) {
    if (p2 === "transcript" && m === "PUT")
      return await transcript(call, who, p1);
    if (p2 === "state" && m === "POST") return await state(call, who, p1);
    if (p2 === "token" && m === "POST") return await token(call, who, p1);
  }
  if (m !== "POST") throw refuse(404, "Not Found");
  if (parts.length === 2 && p0 === "jobs" && p1 === "take")
    return await take(call, who);
  if (parts.length === 3 && p0 === "jobs" && p1 !== undefined && p2 === "ack")
    return await ack(call, who, p1);
  if (parts.length === 1 && p0 === "report") return await report(call, who);
  throw refuse(404, "Not Found");
}

/** `/api/runner/…`, its path's segments after `runner`. Errors are `{"error"}` with their status. */
async function runnerProtocol(
  call: ProtocolCall,
  parts: readonly string[],
): Promise<Response> {
  try {
    return await dispatch(call, parts);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return answer({ error: error.message }, error.status);
    throw error;
  }
}

export type { ProtocolCall };
export { MAX_PIECE, TAKE_RETRIES, WAIT_MAX_S, runnerProtocol };
