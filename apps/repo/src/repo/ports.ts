// The Repo Domain's ports as the Worker wires them: the payer's Tenant through plat-git's
// tenant-client, and the D1 directory through repo's write module (interim until plat-fetch's
// directory/repos-d1 moves into this Worker; the Port interface stays as it is).
import * as WebhooksPort from "../webhooks/webhooks-port.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Forks from "../forks/forks.ts";
import type * as ForksPort from "../forks/forks-port.ts";
import * as NetworkClient from "../network/network-client.ts";
import type { Env } from "../cloudflare.ts";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { Conflict, reads, Refused } from "@githost/directory/d1";
import * as DirectoryRead from "@githost/directory/read";
import {
  claimWiki,
  moveRepo,
  renameRepo,
  settleRepo,
  wikiOf,
} from "@githost/directory/repos";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type * as Engine from "./engine-port.ts";
import { within } from "./engine-deadline.ts";
import * as InboxClient from "../inbox/inbox-client.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as TenantTypes from "../tenant/tenant.ts";
import type * as BeaconPort from "./beacon-port.ts";
import type * as CrossRefsPort from "./cross-refs-port.ts";
import type * as ProjectFactsPort from "./project-facts-port.ts";
import { projectName } from "../projects/projects.ts";
import type * as Projects from "../projects/projects.ts";
import type * as Directory from "./directory-port.ts";
import type * as Inbox from "./inbox-port.ts";
import { engineDomain, engineService } from "@githost/engine/client";
import type {
  CodeAction,
  CodeGranted,
  GrantScope,
} from "@githost/engine/contract";
import * as PlanClient from "@githost/engine/plan-client";
import type * as JobsPort from "./jobs-port.ts";
import { mintPacksGrant, mintRepoSeal } from "./mint.ts";
import type * as PlanPort from "./plan-port.ts";
import type * as Repo from "./repo.ts";
import type * as Tenant from "./tenant-port.ts";

/** git's pack of no objects: `PACK`, version 2, a count of 0, and the SHA-1 of those 12 bytes. */
const EMPTY_PACK = Uint8Array.from(
  atob("UEFDSwAAAAIAAAAAAp0IgjvYqOq1EK1qx1yCPP0+0x4="),
  (c) => c.charCodeAt(0),
);

/** The constraint a rename to a name its owner already has meets (classify's naming). */
const REPOS_OWNER_NAME = "repos.owner_id, repos.name_lc";

/**
 * The access for one Tenant route: repo's service claim for `purpose`. It acts for no principal
 * (`anonymous`): the route's query names who it asks about, and the Tenant answers from its rows.
 */
async function tenantAccess(
  env: Env,
  ref: TenantTypes.Ref,
  purpose: string,
): Promise<TenantTypes.DomainAccess> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose, anonymous: true },
    rid: crypto.randomUUID(),
  });
  return { TenantDomain: env.TenantDomain, token };
}

function tenantPort(env: Env): Tenant.Port {
  return {
    async role(tenantId, q) {
      const ref = { tenantId };
      return TenantClient.role(
        await tenantAccess(env, ref, "authorize"),
        ref,
        q,
      );
    },
    async roles(tenantId, body) {
      const ref = { tenantId };
      return TenantClient.roles(
        await tenantAccess(env, ref, "authorize"),
        ref,
        body,
      );
    },
    async grant(homeId, accountId) {
      const ref = { tenantId: homeId };
      return TenantClient.grant(
        await tenantAccess(env, ref, "authorize"),
        ref,
        accountId,
      );
    },
    async reserve(tenantId, r) {
      const ref = { tenantId };
      try {
        const held = await TenantClient.reserve(
          await tenantAccess(env, ref, "admit"),
          ref,
          r,
        );
        return {
          ok: true,
          reservationId: held.reservationId,
          notice: held.notice,
        };
      } catch (error) {
        if (error instanceof HttpError && error.type === "over-limit")
          return {
            ok: false,
            reason: "over-limit",
            message: error.message,
            limit: error.planLimit,
          };
        throw error;
      }
    },
    async admitCi(tenantId, body) {
      const ref = { tenantId };
      try {
        await TenantClient.admitCi(
          await tenantAccess(env, ref, "admit"),
          ref,
          body,
        );
        return { ok: true };
      } catch (error) {
        if (error instanceof HttpError && error.type === "over-limit")
          return {
            ok: false,
            reason: "over-limit",
            message: error.message,
            limit: error.planLimit,
          };
        throw error;
      }
    },
    async usage(tenantId) {
      const ref = { tenantId };
      return TenantClient.usage(await tenantAccess(env, ref, "usage"), ref);
    },
    async places(tenantId, body) {
      const ref = { tenantId };
      return TenantClient.askPlaces(
        await tenantAccess(env, ref, "places"),
        ref,
        body,
      );
    },
    async chargeCi(tenantId, body) {
      const ref = { tenantId };
      await TenantClient.chargeCi(
        await tenantAccess(env, ref, "usage"),
        ref,
        body,
      );
    },
    async settle(tenantId, s) {
      const ref = { tenantId };
      await TenantClient.settle(await tenantAccess(env, ref, "usage"), ref, s);
    },
    async deliver(tenantId, body) {
      const ref = { tenantId };
      return TenantClient.deliver(
        await tenantAccess(env, ref, "replication"),
        ref,
        body,
      );
    },
    async removeStatus(homeId, statusId, from) {
      const ref = { tenantId: homeId };
      try {
        await TenantClient.removeStatusFrom(
          await tenantAccess(env, ref, "status"),
          ref,
          statusId,
          from,
        );
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    },
    async unlist(tenantId, repoId, cause) {
      const ref = { tenantId };
      await TenantClient.unlist(
        await tenantAccess(env, ref, "unlist"),
        ref,
        repoId,
        cause,
      );
    },
    async audit(tenantId, body) {
      const ref = { tenantId };
      await TenantClient.audit(
        await tenantAccess(env, ref, "audit"),
        ref,
        body,
      );
    },
    async teamIds(orgId, slugs) {
      const ref = { tenantId: orgId };
      const answer = await TenantClient.teamsWhich(
        await tenantAccess(env, ref, "teams"),
        ref,
        { slugs },
      );
      return answer.teams;
    },
    async expandTeams(orgId, slugs, actorId, after) {
      const ref = { tenantId: orgId };
      return TenantClient.expandTeams(
        await tenantAccess(env, ref, "teams"),
        ref,
        { slugs, actorId, after },
      );
    },
    async approvers(tenantId, repoId, except) {
      const ref = { tenantId };
      const answer = await TenantClient.approvers(
        await tenantAccess(env, ref, "authorize"),
        ref,
        repoId,
        except,
      );
      return answer.ids;
    },
    async owns(orgId, accountId) {
      const ref = { tenantId: orgId };
      const which = await TenantClient.membersWhich(
        await tenantAccess(env, ref, "members"),
        ref,
        { ids: [accountId] },
      );
      return which.owners.includes(accountId);
    },
    async issueTypes(tenantId) {
      const ref = { tenantId };
      return TenantClient.issueTypes(
        await tenantAccess(env, ref, "issue-types"),
        ref,
      );
    },
  };
}

/** A principal's Inbox, with repo's `replication` claim acting for no one (the stream names whose). */
function inboxPort(env: Env): Inbox.Port {
  return {
    async deliver(accountId, body) {
      const token = await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "replication", anonymous: true },
        rid: crypto.randomUUID(),
      });
      return InboxClient.replicate(
        { InboxDomain: env.InboxDomain, token },
        { accountId },
        body,
      );
    },
  };
}

/** directory.repos (design/directory.md): repo is its single writer. Each statement is idempotent. */
function directoryPort(env: Env): Directory.Port {
  const writer = () => ({
    reads: reads(env.directory),
    expected: DIRECTORY_MIGRATIONS.length,
  });
  return {
    async claimWiki(parentId) {
      const w = writer();
      try {
        const claimed = await claimWiki(w, parentId);
        return claimed === undefined
          ? { notReady: true }
          : { claimed: { id: claimed.id, name: claimed.name } };
      } catch (e) {
        if (e instanceof Refused)
          throw new HttpError({
            status: 503,
            type: "unavailable",
            message: "the directory is upgrading: try again shortly",
            retryAfter: 5,
          });
        if (!(e instanceof Conflict)) throw e;
        const held = await wikiOf(w.reads, parentId);
        // The name is held by an ordinary repository, made before `.wiki` was refused (validName):
        // never this repository's wiki.
        if (held === undefined) return { taken: true };
        return { held };
      }
    },
    async settle(repoId) {
      await settleRepo(writer(), repoId);
    },
    async wikiOf(parentId) {
      return (await wikiOf(writer().reads, parentId))?.id ?? null;
    },
    async liveRepos(ids) {
      return new Set(
        (await DirectoryRead.reposByIds(writer().reads, ids)).keys(),
      );
    },
    // packages/directory's markDeleted and restoreRepo, statement for statement: its wiki's row goes
    // and comes back with it.
    async markDeleted(repoId, deletedBy) {
      await env.directory
        .prepare(
          "UPDATE repos SET state = 'deleted', at = ?, deleted_by = ? WHERE (id = ? OR wiki_of = ?) AND state = 'ready'",
        )
        .bind(Date.now(), deletedBy, repoId, repoId)
        .run();
    },
    async restore(repoId) {
      await env.directory
        .prepare(
          "UPDATE repos SET state = 'ready', at = ?, deleted_by = NULL WHERE (id = ? OR wiki_of = ?) AND state = 'deleted'",
        )
        .bind(Date.now(), repoId, repoId)
        .run();
    },
    async release(repoId) {
      // Its wiki's too, so a new repository by the name can have a wiki.
      const both = "(SELECT id FROM repos WHERE id = ? OR wiki_of = ?)";
      await env.directory.batch([
        env.directory
          .prepare("DELETE FROM repo_redirects WHERE repo_id IN " + both)
          .bind(repoId, repoId),
        env.directory
          .prepare("DELETE FROM repo_tenants WHERE id IN " + both)
          .bind(repoId, repoId),
        env.directory
          .prepare("DELETE FROM repos WHERE id = ? OR wiki_of = ?")
          .bind(repoId, repoId),
      ]);
    },
    async codeOwners(ownerId, names) {
      const logins = names.filter((n) => !n.includes("/"));
      const agents = names.filter((n) => n.includes("/"));
      const [accountRows, agentRows, ownerRows] = await DirectoryRead.batch(
        DirectoryRead.reads(env.directory),
        [
          DirectoryRead.accountsByLoginsQuery(logins),
          // A file that names a retired agent tells who stands in for it: its Inbox passes it on.
          DirectoryRead.agentsByLoginsQuery(agents, "retired-too"),
          DirectoryRead.accountsByIdsQuery([ownerId]),
        ],
      );
      const ids = new Map<string, number>();
      for (const r of accountRows) ids.set(r.asked, r.id);
      for (const r of agentRows) ids.set(r.asked, r.id);
      const owner = ownerRows[0];
      return {
        owner:
          owner === undefined
            ? null
            : {
                login: owner.login,
                organization: owner.type === "Organization",
              },
        ids,
      };
    },
    async askHearers(ownerId, agentId, max, saverId) {
      const [accounts, people] = await DirectoryRead.batch(
        DirectoryRead.reads(env.directory),
        [
          DirectoryRead.accountsByIdsQuery(
            saverId === null ? [ownerId] : [ownerId, saverId],
          ),
          DirectoryRead.peopleAboveQuery(agentId, max),
        ],
      );
      const saver = accounts.find(
        (a) =>
          a.id === saverId &&
          a.type === "User" &&
          a.revoked === 0 &&
          a.retired_at === null,
      );
      return {
        owner: accounts.find((a) => a.id === ownerId)?.login ?? null,
        saver:
          saver === undefined ? null : { id: saver.id, login: saver.login },
        people: people.map((p) => ({ id: p.id, login: p.login })),
      };
    },
    async siteAdmins(ownerId) {
      const [owners, admins] = await DirectoryRead.batch(
        DirectoryRead.reads(env.directory),
        [
          DirectoryRead.accountsByIdsQuery([ownerId]),
          DirectoryRead.siteAdminsBetweenQuery(
            "",
            null,
            DirectoryRead.MAX_LOOKUP,
          ),
        ],
      );
      return { owner: owners[0]?.login ?? null, ids: admins.map((a) => a.id) };
    },
    async takenNames(ownerIds, names) {
      if (ownerIds.length === 0 || names.length === 0) return new Set();
      const rows = await env.directory
        .prepare(
          "SELECT name_lc FROM repos WHERE owner_id IN (" +
            ownerIds.map(() => "?").join(", ") +
            ") AND name_lc IN (" +
            names.map(() => "?").join(", ") +
            ")",
        )
        .bind(...ownerIds, ...names.map((n) => n.toLowerCase()))
        .all<{ name_lc: string }>();
      return new Set(rows.results.map((r) => r.name_lc));
    },
    async ended(ids) {
      const named = await DirectoryRead.namedByIds(
        DirectoryRead.reads(env.directory),
        ids,
      );
      const out = new Set<number>();
      for (const [id, a] of named.accounts)
        if (a.revoked || a.retiredAt !== undefined) out.add(id);
      for (const [id, g] of named.agents)
        if (g.revoked || g.retiredAt !== undefined) out.add(id);
      return out;
    },
    placeholders(ownerId, names) {
      return DirectoryRead.placeholdersByNames(
        DirectoryRead.reads(env.directory),
        ownerId,
        names,
      );
    },
    async ids(logins, which = "live") {
      const chunks = (xs: readonly string[]): string[][] =>
        Array.from(
          { length: Math.ceil(xs.length / DirectoryRead.MAX_LOOKUP) },
          (_, i) =>
            xs.slice(
              i * DirectoryRead.MAX_LOOKUP,
              (i + 1) * DirectoryRead.MAX_LOOKUP,
            ),
        );
      const people = chunks(logins.filter((n) => !n.includes("/")));
      const agents = chunks(logins.filter((n) => n.includes("/")));
      const rows = await DirectoryRead.batch(
        DirectoryRead.reads(env.directory),
        [
          ...people.map((c) => DirectoryRead.accountsByLoginsQuery(c)),
          ...agents.map((c) => DirectoryRead.agentsByLoginsQuery(c, which)),
        ],
      );
      const out = new Map<string, number>();
      for (const found of rows) for (const r of found) out.set(r.asked, r.id);
      return out;
    },
    async logins(ids) {
      const named = await DirectoryRead.namedByIds(
        DirectoryRead.reads(env.directory),
        ids,
      );
      const out = new Map<number, string>();
      for (const [id, a] of named.accounts) out.set(id, a.login);
      for (const [id, g] of named.agents) out.set(id, g.login);
      return out;
    },
    async rename(repoId, name) {
      try {
        await renameRepo(
          {
            reads: reads(env.directory),
            expected: DIRECTORY_MIGRATIONS.length,
          },
          repoId,
          name,
        );
        return "renamed";
      } catch (e) {
        // The owner's names (the repos_owner_name index); any other constraint is a fault.
        if (e instanceof Conflict && e.on === REPOS_OWNER_NAME) return "taken";
        // D1's migrations are behind this deploy's: a moment, not a fault.
        if (e instanceof Refused)
          throw new HttpError({
            status: 503,
            type: "unavailable",
            message: "the directory is upgrading: try again shortly",
            retryAfter: 5,
          });
        throw e;
      }
    },
    async move(repoId, ownerId, tenantId) {
      try {
        await moveRepo(
          {
            reads: reads(env.directory),
            expected: DIRECTORY_MIGRATIONS.length,
          },
          repoId,
          ownerId,
          tenantId,
        );
        return "moved";
      } catch (e) {
        // The new owner has a repository by this name (the repos_owner_name index).
        if (e instanceof Conflict && e.on === REPOS_OWNER_NAME) return "taken";
        // The new owner isn't a live account (retired, or never was).
        if (e instanceof Refused && e.reason === "stale") return "stale";
        if (e instanceof Refused)
          throw new HttpError({
            status: 503,
            type: "unavailable",
            message: "the directory is upgrading: try again shortly",
            retryAfter: 5,
          });
        throw e;
      }
    },
  };
}

/** A job grant for collection under `repo`'s own prefix: it reads and writes that prefix only. */
async function collectAccess(
  env: Env,
  repo: string,
): Promise<{ grant: string; scope: GrantScope }> {
  const scope: GrantScope = { read: [repo], keys: [], forget: [] };
  const grant = await mintPacksGrant(env.SERVICE_KEYS, {
    purpose: "job",
    for: null,
    repo,
    write: repo,
    scope,
    rid: crypto.randomUUID(),
  });
  return { grant, scope };
}

function enginePort(env: Env): Engine.Port {
  return {
    async listPacks(repo, cursor, area) {
      return engineService.list(
        { EngineService: env.EngineService },
        {
          ...(await collectAccess(env, repo)),
          cursor,
          ...(area === undefined ? {} : { area }),
        },
      );
    },
    async deletePacks(repo, keys) {
      const { deleted } = await engineService.deleteKeys(
        { EngineService: env.EngineService },
        { ...(await collectAccess(env, repo)), keys: [...keys] },
      );
      return deleted;
    },
    async receiveNothing(head) {
      return engineDomain.receivePack(
        { EngineDomain: env.EngineDomain },
        head,
        new Response(EMPTY_PACK).body,
      );
    },
    async putPack(granted, key, pack, index) {
      await engineService.put(
        { EngineService: env.EngineService },
        { ...granted, key },
        pack,
        index,
      );
    },
    async putRoots(granted, key, roots, bytes) {
      await engineService.putStream(
        { EngineService: env.EngineService },
        { ...granted, key, bytes },
        roots,
      );
    },
    async startJob(req) {
      return engineDomain.startJob({ EngineDomain: env.EngineDomain }, req);
    },
    async adopt(req) {
      return engineDomain.adopt({ EngineDomain: env.EngineDomain }, req);
    },
    async searchCode(req) {
      return within(
        "search",
        engineDomain.searchCode({ EngineDomain: env.EngineDomain }, req),
      );
    },
    async logRange(granted, key, from, length) {
      return engineService.logRange(
        { EngineService: env.EngineService },
        { ...granted, key, from, length },
      );
    },
    async logParts(granted, keys) {
      const { texts } = await engineService.logParts(
        { EngineService: env.EngineService },
        { ...granted, keys: [...keys] },
      );
      return texts;
    },
    async deleteLogs(granted, keys) {
      const { deleted } = await engineService.logsDelete(
        { EngineService: env.EngineService },
        { ...granted, keys: [...keys] },
      );
      return deleted;
    },
    async code<T>(
      granted: CodeGranted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      const res = await within(
        action,
        engineDomain.code(
          { EngineDomain: env.EngineDomain },
          { ...granted, action, params: { ...params } },
        ),
      );
      if (res.kind !== "json")
        throw new HttpError({
          status: 502,
          type: "engine",
          message: `engine: ${action} answered a stream`,
        });
      return engineAnswer<T>(action, res.status, res.value);
    },
  };
}

/**
 * The engine's JSON as an answer: a 2xx is the value; a 4xx its refusal, `{error}` (the gateway's
 * codeJson, which read a missing error as "not found"); anything else a throw, which a queue retries.
 */
function engineAnswer<T>(
  action: CodeAction,
  status: number,
  value: unknown,
): Engine.Answer<T> {
  // The engine's JSON, as the caller types it (the gateway's codeJson<T>): unchecked here.
  if (status >= 200 && status < 300) return { ok: true, value: value as T };
  const detail =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ...value }
      : {};
  const error = "error" in detail ? detail.error : undefined;
  if (status >= 400 && status < 500)
    return {
      ok: false,
      status,
      message: typeof error === "string" ? error : "not found",
      detail,
    };
  throw new HttpError({
    status: 502,
    type: "engine",
    message: `engine: ${action}: ${typeof error === "string" ? error : String(status)}`,
  });
}

/** The runner's final refusal, and a job its object says is over: neither is ever asked again. */
const REFUSED: ReadonlySet<number> = new Set([400, 404, 405, 409, 413, 422]);

/** One CI job's object in the engine, `<repoId>-<jobId>`, called under repo's `runner.job` claim. */
function jobsPort(env: Env): JobsPort.Port {
  const call = async (
    repoId: number,
    jobId: number,
    path: "/job" | "/cancel" | "/stop",
    body: unknown,
  ): Promise<Response> => {
    const seal = await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "runner.job", anonymous: true },
      aud: ["engine"],
      rid: crypto.randomUUID(),
    });
    return env.JobDomain.getByName(String(repoId) + "-" + String(jobId)).fetch(
      "https://job" + path,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + seal,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
  };
  return {
    async start(job) {
      try {
        const res = await call(Number(job.repoId), job.jobId, "/job", job);
        if (res.status === 202) {
          const { handed } = await res.json<{ handed: boolean }>();
          return { kind: "taken", handed };
        }
        const { message } = await fromHttpErrorResponse(res);
        return {
          kind: REFUSED.has(res.status) ? "refused" : "retry",
          error: message,
        };
      } catch (error) {
        return {
          kind: "retry",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async cancel(repoId, jobId) {
      try {
        const res = await call(repoId, jobId, "/cancel", {});
        await res.body?.cancel();
      } catch (error) {
        console.error(
          `ci: cancelling ${String(repoId)}-${String(jobId)}: ${String(error)}`,
        );
      }
    },
    async stop(repoId, jobId) {
      const res = await call(repoId, jobId, "/stop", {});
      if (!res.ok) throw await fromHttpErrorResponse(res);
      await res.body?.cancel();
    },
  };
}

/** The engine's planner (EngineService /plan), under repo's `ci.plan` claim. */
function planPort(env: Env): PlanPort.Port {
  const access = async (): Promise<PlanClient.Access> => ({
    EngineService: env.EngineService,
    seal: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "ci.plan", anonymous: true },
      aud: ["engine"],
      rid: crypto.randomUUID(),
    }),
  });
  return {
    async start(input) {
      return PlanClient.start(await access(), input);
    },
    async step(input) {
      return PlanClient.step(await access(), input);
    },
  };
}

/** The forks aspect's calls (forks-port.ts): a parent's refs page and the network's ledger. */
/** A lender's 403 that says its reader can't read it (forks/lend's "unreadable"), body read. */
async function unreadable(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const body: unknown = await res
    .clone()
    .json()
    .catch(() => null);
  if (Reflect.get(Object(body), "type") !== "unreadable") return false;
  await res.body?.cancel();
  return true;
}

function forksPort(env: Env): ForksPort.Port {
  const seal = (purpose: "fork" | "network"): Promise<string> =>
    mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose, anonymous: true },
      rid: crypto.randomUUID(),
    });
  return {
    async refsPage(parentId, forkId, after, visibility) {
      const query = new URLSearchParams({
        fork: String(forkId),
        after,
        visibility,
      });
      const res = await env.RepoDomain.getByName(storageKey(parentId)).fetch(
        "https://repo/forks/refs?" + query.toString(),
        { headers: { Authorization: "Bearer " + (await seal("fork")) } },
      );
      if (res.status === 404 || res.status === 403) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return await res.json<Forks.RefsPage>();
    },
    async lend(headRepoId, base, networkId, track, reader, caller) {
      const res = await env.RepoDomain.getByName(storageKey(headRepoId)).fetch(
        "https://repo/forks/lend",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (await seal("fork")),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            base: base.repoId,
            networkId,
            visibility: base.visibility,
            ...(track === null ? {} : { track, ref: track }),
            reader,
            ...(caller === null ? {} : { caller }),
          }),
        },
      );
      if (await unreadable(res)) return "unreadable";
      if (res.status === 403 || res.status === 404) {
        await res.body?.cancel();
        return "refused";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return await res.json<Forks.Lent>();
    },
    async readers(headRepoId, readers, branch) {
      const res = await env.RepoDomain.getByName(storageKey(headRepoId)).fetch(
        "https://repo/forks/readers",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (await seal("fork")),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ readers, branch }),
        },
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return await res.json<Forks.ReadersAnswer>();
    },
    async upstream(parentId, fork, networkId, branch, reader, caller) {
      const res = await env.RepoDomain.getByName(storageKey(parentId)).fetch(
        "https://repo/forks/lend",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (await seal("fork")),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            base: fork.repoId,
            networkId,
            visibility: fork.visibility,
            ref: branch,
            reader,
            ...(caller === null ? {} : { caller }),
          }),
        },
      );
      if (await unreadable(res)) return "unreadable";
      if (res.status === 403 || res.status === 404) {
        await res.body?.cancel();
        return "refused";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return await res.json<Forks.Lent>();
    },
    async headGone(baseRepoId, told) {
      const res = await env.RepoDomain.getByName(storageKey(baseRepoId)).fetch(
        "https://repo/forks/head-gone",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (await seal("fork")),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(told),
        },
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return await res.json<Forks.HeadGoneAnswer>();
    },
    async synchronized(baseRepoId, body) {
      const res = await env.RepoDomain.getByName(storageKey(baseRepoId)).fetch(
        "https://repo/forks/synchronized",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (await seal("fork")),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return await res.json<Forks.SynchronizedAnswer>();
    },
    async borrow(networkId, holder, keys) {
      await NetworkClient.borrow(
        { NetworkDomain: env.NetworkDomain, token: await seal("network") },
        networkId,
        { holder, keys },
      );
    },
    async release(networkId, holder, keys) {
      const { deletable } = await NetworkClient.release(
        { NetworkDomain: env.NetworkDomain, token: await seal("network") },
        networkId,
        { holder, keys },
      );
      return deletable;
    },
  };
}

/**
 * The Worker's own Beacon entrypoint (ctx.exports, read with a check: workers-types types it as {}).
 * Without one (a Worker that doesn't export it), a purge has no cache to reach and answers true.
 */
function beaconPort(exports: unknown): BeaconPort.Port {
  return {
    async purge(repoId) {
      const b: unknown =
        typeof exports === "object" && exports !== null
          ? Reflect.get(exports, "Beacon")
          : undefined;
      const stub: unknown =
        typeof b === "function"
          ? Reflect.apply(b, undefined, [{ props: {} }])
          : b;
      const purge: unknown =
        (typeof stub === "object" || typeof stub === "function") &&
        stub !== null
          ? Reflect.get(stub, "purge")
          : undefined;
      if (typeof purge !== "function") return true;
      const ok: unknown = await Reflect.apply(purge, stub, [repoId]);
      return ok === true;
    },
  };
}

/**
 * Cross-references out (issues-xref.ts): the directory's ids by name, in one batch, and a target
 * Repo's POST /issues/:n/cross-references on repo's own claim, S(repo, cross-reference).
 */
function crossRefsPort(env: Env): CrossRefsPort.Port {
  return {
    async repoIds(names) {
      const found = await DirectoryRead.reposByNames(
        DirectoryRead.reads(env.directory),
        names,
      );
      const out = new Map<string, number>();
      names.forEach((n, i) => {
        const repo = found[i];
        if (repo !== undefined)
          out.set((n.owner + "/" + n.name).toLowerCase(), repo.id);
      });
      return out;
    },
    async tell(targetRepoId, number, source) {
      const token = await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "cross-reference", anonymous: true },
        rid: crypto.randomUUID(),
      });
      const res = await env.RepoDomain.getByName(
        storageKey(targetRepoId),
      ).fetch("https://repo/issues/" + String(number) + "/cross-references", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(source),
      });
      if (res.status === 404) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      await res.body?.cancel();
      return "told";
    },
    async dropSubLink(to, end, from) {
      const token = await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "sub-issue-link", anonymous: true },
        rid: crypto.randomUUID(),
      });
      const res = await env.RepoDomain.getByName(storageKey(to.repoId)).fetch(
        "https://repo/issues/" + String(to.number) + "/sub-issue-link",
        {
          method: "DELETE",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            end,
            repo_id: from.repoId,
            number: from.number,
          }),
        },
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      await res.body?.cancel();
      return "told";
    },
    async depLink(to, tell) {
      const token = await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "dependency-link", anonymous: true },
        rid: crypto.randomUUID(),
      });
      const res = await env.RepoDomain.getByName(storageKey(to.repoId)).fetch(
        "https://repo/issues/" + String(to.number) + "/dependency-link",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            side: tell.side,
            repo_id: tell.from.repoId,
            number: tell.from.number,
            open: tell.open ?? null,
          }),
        },
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return "gone";
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      await res.body?.cancel();
      return "told";
    },
  };
}

/**
 * Project items (project-items-ops.ts): a Project's PUT /items/facts on repo's own claim, S(repo,
 * project-facts). 404, the Project or its item gone, is the end of that membership.
 */
function projectFactsPort(env: Env): ProjectFactsPort.Port {
  const put = async <T>(
    projectId: number,
    path: string,
    told: ProjectFactsPort.Told,
  ): Promise<T | "gone"> => {
    const token = await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "project-facts", anonymous: true },
      rid: crypto.randomUUID(),
    });
    const res = await env.ProjectDomain.getByName(projectName(projectId)).fetch(
      "https://project" + path,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(told),
      },
    );
    if (res.status === 404) {
      await res.body?.cancel();
      return "gone";
    }
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return res.json<T>();
  };
  return {
    tell: (projectId, told) =>
      put<Projects.FactsAnswer>(projectId, "/items/facts", told),
    offer: (projectId, told) =>
      put<Projects.OfferAnswer>(projectId, "/items/offer", told),
  };
}

/** The ports from env, and the Beacon from `exports` (the Domain's ctx.exports). */
function portsFromEnv(env: Env, exports?: unknown): Repo.Ports {
  return {
    beacon: beaconPort(exports),
    crossRefs: crossRefsPort(env),
    projectFacts: projectFactsPort(env),
    webhooks: WebhooksPort.portFromEnv(env),
    forks: forksPort(env),
    tenant: tenantPort(env),
    planner: planPort(env),
    jobs: jobsPort(env),
    directory: directoryPort(env),
    engine: enginePort(env),
    inbox: inboxPort(env),
  };
}

export { portsFromEnv };
