// The acceptance interface's three endpoints (acceptance.ts), each a fixed number of calls whatever
// its input (routes.ts ACCEPTANCE_ROUTES has each bound). Every call is S(api, acceptance), acting for
// no one: its authority is that api checked ACCEPTANCE_TOKEN, and the callee's route takes it from
// api alone.
// - agents: auth's `POST /service/acceptance/agents` (1).
// - repos: the writers and readers by login in one directory query (≤1), repo's `POST /repos` (1),
//   then their grants in one Tenant call (≤1). An unknown name is refused before anything is made.
// - log: the repository by name (1), the ref log in pages of LOG_LIMIT_MAX (≤LOG_PAGES), and the
//   agents' names in one directory batch (≤1).
import { createAcceptanceAgent } from "@githost/auth/service-client";
import {
  ACCEPTANCE_AGENTS,
  invalidLogin,
  validAcceptanceLogin,
} from "@githost/auth/names";
import {
  agentsByLogins,
  namedByIds,
  reads,
  repoByName,
  TooMany,
  type Named,
} from "@githost/directory/read";
import { statusOf } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import { LOG_LIMIT_MAX } from "@githost/repo/refs";
import type * as Repo from "@githost/repo/repo";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import * as Acceptance from "./acceptance.ts";
import { createRepo, logAfter } from "./acceptance-client.ts";

/** What an acceptance call needs: the bindings and the request's id and clock. */
interface AcceptanceCall {
  readonly env: Bindings;
  readonly url: URL;
  readonly request: Request;
  readonly rid: string;
  readonly now: number;
}

/** S(api, acceptance) for `callee`, acting for no one. */
async function acceptanceClaim(
  call: AcceptanceCall,
  callee: "auth" | "repo",
): Promise<string> {
  return await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee,
      purpose: "acceptance",
      acting: { kind: "anonymous" },
      rid: call.rid,
    },
    call.now,
  );
}

/** The public origin without its trailing slashes, or the request's own. */
function publicOrigin(env: Bindings, url: URL): string {
  const o = env.PUBLIC_ORIGIN.trim().replace(/\/+$/, "");
  return o === "" ? url.origin : o;
}

/**
 * @route POST /acceptance/agents
 */
async function postAgents(call: AcceptanceCall): Promise<Response> {
  const body = await Acceptance.readObject(call.request);
  const name = body?.["name"];
  if (typeof name !== "string" || !validAcceptanceLogin(name))
    return Acceptance.refuse(400, invalidLogin("invalid name", name));
  let token: string;
  try {
    const made = await createAcceptanceAgent(
      {
        AuthService: call.env.AuthService,
        token: await acceptanceClaim(call, "auth"),
      },
      { name },
    );
    token = made.token;
  } catch (error) {
    const status = statusOf(error);
    if (status === 409) return Acceptance.refuse(409, "agent exists");
    if (status === 422)
      return Acceptance.refuse(400, invalidLogin("invalid name", name));
    throw error;
  }
  const answer: Acceptance.AgentAnswer = { name, token };
  return Acceptance.json(answer, 201);
}

const isNameList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** One grant of the new repository, by name as asked. */
interface NamedGrant {
  readonly name: string;
  readonly role: "write" | "read";
}

/** Writers and readers as grants, each name once: a name in both lists is a writer (the gateway's rule). */
function grantsOf(
  writers: readonly string[],
  readers: readonly string[],
): NamedGrant[] {
  const seen = new Set<string>();
  const grants: NamedGrant[] = [];
  for (const [names, role] of [
    [writers, "write"],
    [readers, "read"],
  ] as const)
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      grants.push({ name, role });
    }
  return grants;
}

/**
 * @route POST /acceptance/repos
 */
async function postRepos(call: AcceptanceCall): Promise<Response> {
  const { env } = call;
  const body = await Acceptance.readObject(call.request);
  const name = body?.["name"];
  const writers = body?.["writers"] ?? [];
  const readers = body?.["readers"] ?? [];
  if (typeof name !== "string" || !Acceptance.validRepoName(name))
    return Acceptance.refuse(400, "invalid name");
  if (!isNameList(writers) || !isNameList(readers))
    return Acceptance.refuse(400, "writers and readers must be lists of names");
  const grants = grantsOf(writers, readers);
  if (grants.length > Acceptance.MAX_GRANTS)
    return Acceptance.refuse(
      422,
      "at most " + String(Acceptance.MAX_GRANTS) + " writers and readers",
    );

  // The names, in one directory query (none when there are none): an acceptance agent's login is
  // `acceptance-agents/<name>`, held by auth's holder (Acceptance.agentLogin).
  const found = await agentsByLogins(
    reads(env.directory),
    grants.map((g) => Acceptance.agentLogin(g.name)),
  );
  const resolved: { id: number; role: NamedGrant["role"] }[] = [];
  const unknown: string[] = [];
  for (const g of grants) {
    const agent = found.get(Acceptance.agentLogin(g.name).toLowerCase());
    if (
      agent !== undefined &&
      agent.owner.toLowerCase() === ACCEPTANCE_AGENTS &&
      agent.ownerType === "User"
    )
      resolved.push({ id: agent.id, role: g.role });
    else unknown.push(g.name);
  }
  if (unknown.length > 0)
    return Acceptance.refuse(422, "no such agents: " + unknown.join(", "));

  let created: { readonly repoId: number };
  try {
    created = await createRepo(
      {
        RepoService: env.RepoService,
        token: await acceptanceClaim(call, "repo"),
      },
      {
        owner: { id: Acceptance.ACCEPTANCE_ORG_ID },
        name,
        visibility: "private",
      },
    );
  } catch (error) {
    const status = statusOf(error);
    // repo answers 422 for a name taken (api checked its shape already), 409 for one a deleted
    // repository holds: the interface says both the same way.
    if (status === 422 || status === 409)
      return Acceptance.refuse(409, "repo exists");
    if (status === 404) return Acceptance.refuse(500, "no acceptance org");
    if (status === 403 && error instanceof HttpError)
      return Acceptance.refuse(403, error.message);
    throw error;
  }

  // The grants, once more if the first try fails (bulkAccess is idempotent). A repository its
  // writers can't push to is never a 2xx: after the second failure the battery sees one.
  if (resolved.length > 0) {
    const grant = async (): Promise<void> => {
      await TenantClient.bulkAccess(
        {
          TenantDomain: env.TenantDomain,
          token: await acceptanceClaim(call, "repo"),
        },
        { tenantId: Acceptance.ACCEPTANCE_ORG_ID },
        created.repoId,
        { grants: resolved },
      );
    };
    try {
      await grant();
    } catch (first) {
      console.error("acceptance: granting failed; trying once more", first);
      try {
        await grant();
      } catch (second) {
        console.error("acceptance: granting failed again", second);
        return Acceptance.refuse(
          502,
          "repository " +
            name +
            " was made, but its writers and readers weren't granted",
        );
      }
    }
  }
  const answer: Acceptance.RepoAnswer = {
    url:
      publicOrigin(env, call.url) +
      "/" +
      Acceptance.ACCEPTANCE_OWNER +
      "/" +
      name +
      ".git",
  };
  return Acceptance.json(answer, 201);
}

/** Who made an update, as the interface names them: an acceptance agent by its bare name. */
function agentOf(named: Named, by: Repo.RefUpdate["by"]): string {
  if (by === null) return "";
  const agent = named.agents.get(by.accountId);
  if (agent !== undefined)
    return agent.owner.toLowerCase() === ACCEPTANCE_AGENTS
      ? agent.name
      : agent.login;
  return named.accounts.get(by.accountId)?.login ?? "";
}

/**
 * @route GET /acceptance/repos/:name/log
 */
async function getLog(call: AcceptanceCall, name: string): Promise<Response> {
  const { env } = call;
  const r = reads(env.directory);
  const repo = await repoByName(r, Acceptance.ACCEPTANCE_OWNER, name);
  if (repo === undefined) return Acceptance.refuse(404, "not found");
  const access = {
    RepoDomain: env.RepoDomain,
    token: await acceptanceClaim(call, "repo"),
  };
  const updates: Repo.RefUpdate[] = [];
  let after = 0;
  let more = true;
  for (let page = 0; more && page < Acceptance.LOG_PAGES; page++) {
    let got: Repo.Page<Repo.RefUpdate>;
    try {
      got = await logAfter(access, repo.id, after, LOG_LIMIT_MAX);
    } catch (error) {
      if (statusOf(error) === 404) return Acceptance.refuse(404, "not found");
      throw error;
    }
    updates.push(...got.items);
    const last = got.items.at(-1);
    more = got.next !== null && last !== undefined;
    if (last !== undefined) after = last.seq;
  }
  // More than one request reads: refused whole, never cut short (the interface is every update).
  if (more)
    return Acceptance.refuse(
      500,
      "the log has more than " +
        String(Acceptance.LOG_PAGES * LOG_LIMIT_MAX) +
        " updates, more than api reads in one request",
    );
  const ids = [
    ...new Set(updates.flatMap((u) => (u.by === null ? [] : [u.by.accountId]))),
  ];
  let named: Named;
  try {
    named = await namedByIds(r, ids);
  } catch (error) {
    // More than MAX_LOOKUP of one kind (people or agents): the directory refuses, never cuts.
    if (error instanceof TooMany)
      return Acceptance.refuse(
        500,
        "the log names more accounts than api names in one request",
      );
    throw error;
  }
  const log: Acceptance.LogEntry[] = updates.map((u) => ({
    agent: agentOf(named, u.by),
    ref: u.ref,
    old: u.old,
    new: u.new,
  }));
  return Acceptance.json(log, 200);
}

export type { AcceptanceCall };
export { getLog, postAgents, postRepos };
