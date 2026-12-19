// Registering runners over REST (the gateway's runners/runners-routes.ts; docs/api/runners.md): a
// person's under `/api/v3/user/runners`, an organization's under `/api/v3/orgs/:org/runners`.
// `githostd register` calls POST …/user/runners with a person's token. The credential is answered
// once, at registration.
//
// auth's runner aspect decides who may (runner-ops.ts: a person's runners are their own, an org's
// its owners' to change and its members' to read; an agent holds none) and checks the body; the
// runner's RunnerQueue is constructed, sized and revoked after it, on the caller's seal, as
// Settings → Runners does (apps/web/src/lib/account/runners.ts), so the queue takes no more than
// the owner allows and a removed runner takes nothing.
//
// Subrequests, past the caller's (CALLER_CALLS): an org's id from the directory (1); then list 2
// (auth's list, the creators' names), register 2 (auth, the queue's construct), show 3 (auth's
// runner and the queue's view together, the names), update 3 (auth, the queue, the name), remove 2;
// who may start agents on a computer 2 (auth's list, the names), and a change to it 3 (the account's
// id from the directory, auth's change, the names).
import * as RunnerClient from "@githost/auth/runner-client";
import type * as AuthRunner from "@githost/auth/runner";
import {
  accountByLogin,
  agentsByLogins,
  namedByIds,
  reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as RunnerQueue from "@githost/repo/runner-queue";
import {
  READ_METER,
  WRITE_METER,
  callerOf,
  type RestCall,
} from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** The newest jobs one runner's view shows (main's RUNNER_JOBS_SHOWN). */
const JOBS_SHOWN = 20;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** Whose runners: the caller's own (`user`), or an organization's by login. */
type Owner =
  | { readonly kind: "user" }
  | { readonly kind: "org"; readonly login: string };

/** The owner's account, and the caller's seal for auth and the queue. */
interface Resolved {
  readonly accountId: number;
  readonly login: string;
  readonly type: "User" | "Organization";
  readonly seal: string;
}

async function resolve(
  call: RestCall,
  owner: Owner,
  write: boolean,
): Promise<Resolved> {
  const caller = await callerOf(call, write ? WRITE_METER : READ_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (owner.kind === "user")
    return {
      accountId: caller.principal.id,
      login: caller.principal.login,
      type: "User",
      seal: caller.seal,
    };
  const org = await accountByLogin(reads(call.env.directory), owner.login);
  if (org === undefined || org.type !== "Organization") throw notFound();
  return {
    accountId: org.id,
    login: org.login,
    type: "Organization",
    seal: caller.seal,
  };
}

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A runner as main answered it: its creator by login. */
function runnerOut(r: AuthRunner.View, owner: string, creator: string | null) {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    capacity: r.capacity,
    owner,
    created_at: iso(r.createdAt),
    created_by: creator,
    last_used_at: iso(r.lastUsedAt),
    removed_at: iso(r.revokedAt),
    removed_by: r.revokedBy,
  };
}

const accountAccess = (call: RestCall, seal: string) => ({
  AccountDomain: call.env.AccountDomain,
  token: seal,
});

const queueAccess = (
  call: RestCall,
  seal: string,
): RunnerQueue.DomainAccess => ({
  RunnerQueueDomain: call.env.RunnerQueueDomain,
  token: seal,
});

/** Accounts' and agents' logins by id, from the directory: one batch. */
async function loginsOf(
  call: RestCall,
  ids: readonly number[],
): Promise<(id: number) => string | null> {
  const named = await namedByIds(reads(call.env.directory), ids);
  return (id) =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null;
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "Problems parsing JSON",
    });
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "Problems parsing JSON",
    });
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/** A runner id as auth mints them, else 404 before any call. */
function runnerIdOf(id: string): string {
  if (!/^[0-9a-f]{16}$/.test(id)) throw notFound();
  return id;
}

async function list(call: RestCall, owner: Owner): Promise<Response> {
  const o = await resolve(call, owner, false);
  const all = await RunnerClient.listRunners(accountAccess(call, o.seal), {
    accountId: o.accountId,
  });
  const live = all.runners.filter((r) => r.revokedAt === null);
  const removed = all.removed;
  const login = await loginsOf(
    call,
    [...live, ...removed].map((r) => r.createdBy),
  );
  return json({
    total_count: live.length,
    runners: live.map((r) => runnerOut(r, o.login, login(r.createdBy))),
    // Removed in the last 30 days, newest first, with who removed it: the owner or the computer itself.
    removed: removed.map((r) => runnerOut(r, o.login, login(r.createdBy))),
  });
}

async function register(call: RestCall, owner: Owner): Promise<Response> {
  const o = await resolve(call, owner, true);
  const b = await bodyOf(call.request);
  const name = b["name"];
  const kind = b["kind"] ?? "local";
  const capacity = b["capacity"] ?? null;
  if (typeof name !== "string" || kind !== "local")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "name is required: 1 to 100 characters; kind must be local",
    });
  if (capacity !== null && typeof capacity !== "number")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "capacity must be a whole number from 1 to 64",
    });
  // auth checks the name, the capacity and who may, and answers the credential once.
  const made = await RunnerClient.registerRunner(
    accountAccess(call, o.seal),
    { accountId: o.accountId },
    { name: name.trim(), kind, capacity },
  );
  // Its queue, which it takes its jobs from: constructed once (409 when it already is).
  await RunnerQueueClient.create(queueAccess(call, o.seal), {
    runnerId: made.runner.id,
    ownerId: o.accountId,
    ownerType: o.type,
    name: made.runner.name,
    kind: made.runner.kind,
    capacity: made.runner.capacity,
  }).catch((e: unknown) => {
    if (!(e instanceof HttpError) || e.status !== 409) throw e;
  });
  return json(
    { ...runnerOut(made.runner, o.login, null), token: made.token },
    201,
  );
}

async function show(
  call: RestCall,
  owner: Owner,
  id: string,
): Promise<Response> {
  const runnerId = runnerIdOf(id);
  const o = await resolve(call, owner, false);
  const [r, v] = await Promise.all([
    RunnerClient.getRunner(
      accountAccess(call, o.seal),
      { accountId: o.accountId },
      runnerId,
    ),
    RunnerQueueClient.view(queueAccess(call, o.seal), { runnerId }),
  ]);
  if (r.revokedAt !== null || v.runner.ownerId !== o.accountId)
    throw notFound();
  const jobs = v.jobs.slice(0, JOBS_SHOWN);
  const login = await loginsOf(call, [
    r.createdBy,
    ...v.sessions.map((s) => s.agentId),
    ...jobs.map((j) => j.agentId),
  ]);
  return json({
    ...runnerOut(r, o.login, login(r.createdBy)),
    seen_at: iso(v.runner.seenAt),
    disk_free: v.runner.diskFree,
    sessions: v.sessions.map((s) => ({
      id: s.id,
      agent: login(s.agentId),
      state: s.state,
      since: iso(s.since),
      native_id: s.nativeId,
      ...(s.why !== null ? { why: s.why } : {}),
    })),
    folders: v.folders.map((f) => ({
      agent: f.agent,
      bytes: f.bytes,
      at: iso(f.at),
    })),
    jobs: jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      agent: login(j.agentId),
      session: j.session,
      state: j.state,
      tries: j.tries,
      created_at: iso(j.createdAt),
      done_at: iso(j.doneAt),
      result: j.result,
    })),
    jobs_truncated: v.jobs.length > JOBS_SHOWN,
    jobs_pruned_before: iso(v.jobsPrunedBefore),
  });
}

async function update(
  call: RestCall,
  owner: Owner,
  id: string,
): Promise<Response> {
  const runnerId = runnerIdOf(id);
  const o = await resolve(call, owner, true);
  const capacity = (await bodyOf(call.request))["capacity"];
  if (typeof capacity !== "number")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "capacity must be a whole number from 1 to 64",
    });
  const r = await RunnerClient.setRunnerCapacity(
    accountAccess(call, o.seal),
    { accountId: o.accountId },
    runnerId,
    { capacity },
  );
  // The queue leases no more at once than this: lowering it bites.
  await RunnerQueueClient.setCapacity(
    queueAccess(call, o.seal),
    { runnerId },
    { capacity },
  );
  const login = await loginsOf(call, [r.createdBy]);
  return json(runnerOut(r, o.login, login(r.createdBy)));
}

async function remove(
  call: RestCall,
  owner: Owner,
  id: string,
): Promise<Response> {
  const runnerId = runnerIdOf(id);
  const o = await resolve(call, owner, true);
  await RunnerClient.removeRunner(
    accountAccess(call, o.seal),
    { accountId: o.accountId },
    runnerId,
  );
  // Its queue refuses new jobs and the runner takes nothing more, even on a seal minted before.
  await RunnerQueueClient.revoke(queueAccess(call, o.seal), { runnerId });
  return new Response(null, { status: 204 });
}

/** A computer's list as REST answers it: whoever registered it, and the others, by login. */
async function allowedOut(
  call: RestCall,
  list: AuthRunner.AllowedList,
): Promise<Response> {
  const login = await loginsOf(call, [
    list.createdBy,
    ...list.allowed.flatMap((a) => [a.allowedId, a.addedBy]),
  ]);
  return json({
    registered_by: login(list.createdBy),
    allowed: list.allowed.map((a) => ({
      login: login(a.allowedId),
      added_by: login(a.addedBy),
      added_at: iso(a.addedAt),
    })),
  });
}

/** A person's login, or an agent's `owner/name`, to its id; 404 for none. */
async function idOfLogin(call: RestCall, login: string): Promise<number> {
  const found = login.includes("/")
    ? (await agentsByLogins(reads(call.env.directory), [login])).get(
        login.toLowerCase(),
      )
    : await accountByLogin(reads(call.env.directory), login);
  if (found === undefined) throw notFound();
  return found.id;
}

/**
 * Who may start agents on a computer: GET the list; PUT or DELETE `…/allowed/<login>` to add someone,
 * a person or an agent (`owner/name`), or take them off. Whoever registered it is always on it.
 *
 * @route GET /api/v3/user/runners/:runner_id/allowed
 * @route PUT /api/v3/user/runners/:runner_id/allowed/:login
 * @route DELETE /api/v3/user/runners/:runner_id/allowed/:login
 * @route GET /api/v3/orgs/:org/runners/:runner_id/allowed
 * @route PUT /api/v3/orgs/:org/runners/:runner_id/allowed/:login
 * @route DELETE /api/v3/orgs/:org/runners/:runner_id/allowed/:login
 */
async function allowedRoute(
  call: RestCall,
  owner: Owner,
  id: string,
  login: string | undefined,
): Promise<Response> {
  const m = call.request.method;
  const runnerId = runnerIdOf(id);
  if (login === undefined && m === "GET") {
    const o = await resolve(call, owner, false);
    return await allowedOut(
      call,
      await RunnerClient.listAllowed(
        accountAccess(call, o.seal),
        { accountId: o.accountId },
        runnerId,
      ),
    );
  }
  if (login !== undefined && (m === "PUT" || m === "DELETE")) {
    const o = await resolve(call, owner, true);
    const allowedId = await idOfLogin(call, login);
    return await allowedOut(
      call,
      await RunnerClient.changeAllowed(
        accountAccess(call, o.seal),
        { accountId: o.accountId },
        runnerId,
        allowedId,
        m === "PUT" ? "added" : "removed",
      ),
    );
  }
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
}

/**
 * @route GET /api/v3/user/runners
 * @route POST /api/v3/user/runners
 * @route GET /api/v3/user/runners/:runner_id
 * @route PATCH /api/v3/user/runners/:runner_id
 * @route DELETE /api/v3/user/runners/:runner_id
 * @route GET /api/v3/orgs/:org/runners
 * @route POST /api/v3/orgs/:org/runners
 * @route GET /api/v3/orgs/:org/runners/:runner_id
 * @route PATCH /api/v3/orgs/:org/runners/:runner_id
 * @route DELETE /api/v3/orgs/:org/runners/:runner_id
 */
async function runnersRoute(
  call: RestCall,
  owner: Owner,
  id: string | undefined,
): Promise<Response> {
  const m = call.request.method;
  if (id === undefined) {
    if (m === "GET") return await list(call, owner);
    if (m === "POST") return await register(call, owner);
  } else {
    if (m === "GET") return await show(call, owner, id);
    if (m === "PATCH") return await update(call, owner, id);
    if (m === "DELETE") return await remove(call, owner, id);
  }
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
}

export type { Owner };
export { allowedRoute, bodyOf, iso, resolve, runnersRoute };
