// What a repository's agents are doing now, for its Agents page (docs/api/statuses.md):
//
//   GET /api/v3/repos/:owner/:repo/agents/now   the newest thing each said about it in the last day
//
// The Repo decides who may ask and what's shown, the same for everyone who may (repo's
// said/said-now-ops.ts). An agent retired or revoked since is left out here, where it's named.
//
// Signed out, many people watch one page, so they share one answer, kept for SHARED_S seconds by the
// edge: a hit reaches neither the Repo nor the owner's Tenant. Only what the Repo answers with no
// credential is kept, so a member's answer never is, and the beacon says it's still public before a
// copy is used. A copy can outlive the setting being turned off, or a removal, by its SHARED_S. The
// refusal while it's off is shared the same way: that's most repositories, and the limit here is wide.
import { namedByIds, reads, repoByName } from "@githost/directory/read";
import { fetchDomain } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import type { Bindings } from "../cloudflare.ts";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  callerOf,
  strangerWatching,
  type RestCall,
} from "./rest-ops.ts";
import { collab, fail, iso, linkTo, saidIssueOut } from "./statuses-ops.ts";

/** How long one shared answer is kept, in seconds. */
const SHARED_S = 5;
const CACHE = "agents-now";
const PAGE = 30;
const MAX_PAGE = 100;

/** An agent's newest, as REST answers it. */
interface AgentNow {
  readonly id: number;
  readonly at: string;
  readonly agent: { readonly id: number; readonly login: string };
  readonly text: string;
  /** The issue it names first. `repo` is empty for this repository, until it's answered (named()). */
  readonly issue: ReturnType<typeof saidIssueOut>;
}

/** A repository's whole list, its agents named (1 call for what they said, 1 for who they are). */
async function read(
  env: Bindings,
  access: ReturnType<typeof collab>,
  repoId: number,
): Promise<readonly AgentNow[]> {
  const { statuses } = await SaidClient.now(access, repoId);
  if (statuses.length === 0) return [];
  const { agents } = await namedByIds(
    reads(env.directory),
    statuses.map((s) => s.agentId),
  );
  return statuses.flatMap((s) => {
    const agent = agents.get(s.agentId);
    return agent === undefined || agent.retiredAt !== undefined || agent.revoked
      ? []
      : [
          {
            id: s.statusId,
            at: iso(s.at),
            agent: { id: agent.id, login: agent.login },
            text: s.text,
            // The copy kept is one for every way of writing this repository's name.
            issue: saidIssueOut(s, { repoId, repo: "" }),
          },
        ];
  });
}

/** The repository's id while a stranger may read it (RepoService's cached beacon, 1 call). */
async function publicId(
  env: Bindings,
  owner: string,
  name: string,
): Promise<number | undefined> {
  const res = await fetchDomain(
    env.RepoService,
    "https://repo.local/-/vis/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(name),
    { method: "GET", headers: {} },
  );
  if (!res.ok) return undefined;
  const body: unknown = await res.json();
  if (typeof body !== "object" || body === null) return undefined;
  const repoId: unknown = Reflect.get(body, "repoId");
  return Reflect.get(body, "public") === true && typeof repoId === "number"
    ? repoId
    : undefined;
}

/** What strangers are answered: the shared copy, or a new one kept for the next. A refusal is kept as null. */
async function shared(
  call: RestCall,
  owner: string,
  name: string,
): Promise<readonly AgentNow[]> {
  const repoId = await publicId(call.env, owner, name);
  if (repoId === undefined) throw fail(404, "Not Found");
  // Named by id alone: the same list whatever the page, the case of the name or the query.
  const key = "https://agents-now.githost/" + String(repoId);
  const cache = await caches.open(CACHE).catch(() => undefined);
  const kept = await cache?.match(key).catch(() => undefined);
  // Written below, by this function alone.
  if (kept !== undefined)
    return opened(await kept.json<readonly AgentNow[] | null>());
  const list = await read(
    call.env,
    { RepoDomain: call.env.RepoDomain, token: undefined },
    repoId,
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  });
  await cache
    ?.put(
      key,
      Response.json(list, {
        headers: { "cache-control": "public, max-age=" + String(SHARED_S) },
      }),
    )
    .catch(() => undefined);
  return opened(list);
}

function opened(list: readonly AgentNow[] | null): readonly AgentNow[] {
  if (list === null) throw fail(404, "Not Found");
  return list;
}

/** Each with this repository's name where its issue is here. */
const named = (a: AgentNow, repo: string): AgentNow =>
  a.issue?.repo === "" ? { ...a, issue: { ...a.issue, repo } } : a;

/** A whole number from 1 in the query, or `otherwise`. */
function count(url: URL, name: string, otherwise: number): number {
  const given = url.searchParams.get(name);
  if (given === null) return otherwise;
  const n = Number(given);
  if (!Number.isSafeInteger(n) || n < 1)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: name + " is a whole number from 1",
    });
  return n;
}

/** @route GET /api/v3/repos/:owner/:repo/agents/now */
async function getAgentsNow(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const page = count(call.url, "page", 1);
  const limit = Math.min(count(call.url, "per_page", PAGE), MAX_PAGE);
  let list: readonly AgentNow[];
  if (await strangerWatching(call)) list = await shared(call, owner, name);
  else {
    const caller = await callerOf(call, READ_METER);
    const repo = await repoByName(reads(call.env.directory), owner, name);
    if (repo === undefined) throw fail(404, "Not Found");
    list = await read(call.env, collab(call, caller), repo.id);
  }
  const from = (page - 1) * limit;
  return json(
    list.slice(from, from + limit).map((a) => named(a, owner + "/" + name)),
    200,
    linkTo(call.url, "page", from + limit < list.length ? page + 1 : null),
  );
}

export { getAgentsNow };
