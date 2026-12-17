// A repository's keys, by name, for programs: Repo's `/keys/named/:name` on the caller's seal. Repo decides who
// may (secrets:write; to save, change or give, a person who chose to: signed in, or on a token they made
// signed in; or an agent on its own token, which gives only a key it saved, only below itself) and opens a
// value sealed to the repository's public key (GET actions/secrets/public-key), as `gh secret set` seals one.
// A key's value is never answered, nor its box.
//
// Subrequests: the caller (CALLER_CALLS), the directory's repository (1), an agent by login (1, to give or
// take away), the Repo (1).
import { agentsByLogins, repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as KeysClient from "@githost/repo/keys-repo-client";
import { signedIn } from "@githost/rest/names";
import type { Deps } from "@githost/rest/deps";
import { json } from "./rest-http.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method-not-allowed",
    message: "Method Not Allowed",
  });
};

/** The caller's deps: 401 for a stranger, before the repository is looked up. */
async function askerOf(call: RestCall): Promise<Deps> {
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  return deps;
}

async function repoIdOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<number> {
  const repo = await repoByName(deps.directory, owner, name);
  return repo?.id ?? notFound();
}

/** The live agent `login`: 422 when there's none, as the key's page says it. */
async function agentOf(
  deps: Deps,
  login: string,
): Promise<{ readonly id: number; readonly ownerId: number }> {
  const agent = (await agentsByLogins(deps.directory, [login])).get(
    login.toLowerCase(),
  );
  if (agent === undefined)
    throw new HttpError({
      status: 422,
      type: "no-agent",
      message: "There's no agent called " + login,
    });
  return agent;
}

/** `until` as a give's body may say it: ms since the epoch, or null for until it's taken away. */
function untilOf(body: unknown): number | null {
  const until =
    typeof body === "object" && body !== null
      ? (Reflect.get(body, "until") as unknown)
      : undefined;
  if (until === undefined || until === null) return null;
  if (typeof until === "number" && Number.isSafeInteger(until)) return until;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "until: a time in ms, or null",
  });
}

/**
 * @route /api/repos/:owner/:repo/keys/:name, and /agents/:login, /workflows and /mirror below it
 */
async function routeRepoKeys(
  call: RestCall,
  method: string,
  owner: string,
  repo: string,
  rest: readonly string[],
): Promise<Response> {
  const [name, area, login, ...more] = rest;
  if (name === undefined || name === "" || more.length > 0) return notFound();
  const deps = await askerOf(call);
  // Asks: no key is named "asks" (a key's name is in capitals).
  if (name === "asks" && login === undefined)
    return await routeAsks(call, deps, method, owner, repo, area);
  if (area === undefined) {
    const repoId = await repoIdOf(deps, owner, repo);
    switch (method) {
      case "GET":
        return json(await KeysClient.viewNamed(deps.collab, repoId, name));
      case "PUT": {
        const body = await bodyOf(call.request);
        const { view, created } = await KeysClient.putNamed(
          deps.collab,
          repoId,
          name,
          body,
        );
        return json(view, created ? 201 : 200);
      }
      case "DELETE":
        await KeysClient.removeNamed(deps.collab, repoId, name);
        return new Response(null, { status: 204 });
      default:
        return notAllowed();
    }
  }
  if (area === "uses" && login === undefined) {
    if (method !== "GET") return notAllowed();
    const repoId = await repoIdOf(deps, owner, repo);
    return json(
      await KeysClient.used(
        deps.collab,
        repoId,
        name,
        call.url.searchParams.get("after"),
      ),
    );
  }
  if (area === "workflows" && login === undefined) {
    const repoId = await repoIdOf(deps, owner, repo);
    switch (method) {
      case "PUT": {
        const until = untilOf(await bodyOf(call.request));
        return json(
          await KeysClient.giveWorkflowsNamed(deps.collab, repoId, name, {
            until,
          }),
        );
      }
      case "DELETE":
        await KeysClient.takeWorkflowsNamed(deps.collab, repoId, name);
        return new Response(null, { status: 204 });
      default:
        return notAllowed();
    }
  }
  if (area === "mirror" && login === undefined) {
    const repoId = await repoIdOf(deps, owner, repo);
    switch (method) {
      case "PUT":
        return json(
          await KeysClient.giveMirrorNamed(deps.collab, repoId, name),
        );
      case "DELETE":
        await KeysClient.takeMirrorNamed(deps.collab, repoId, name);
        return new Response(null, { status: 204 });
      default:
        return notAllowed();
    }
  }
  if (area !== "agents" || login === undefined || login === "")
    return notFound();
  if (method !== "PUT" && method !== "DELETE") return notAllowed();
  const body = method === "PUT" ? await bodyOf(call.request) : undefined;
  const repoId = await repoIdOf(deps, owner, repo);
  const agent = await agentOf(deps, login);
  if (method === "DELETE") {
    await KeysClient.takeNamed(deps.collab, repoId, name, agent.id);
    return new Response(null, { status: 204 });
  }
  return json(
    await KeysClient.giveNamed(deps.collab, repoId, name, agent.id, {
      ownerId: agent.ownerId,
      until: untilOf(body),
    }),
  );
}

/** /api/repos/:owner/:repo/keys/asks, and /:id below it. */
async function routeAsks(
  call: RestCall,
  deps: Deps,
  method: string,
  owner: string,
  repo: string,
  id: string | undefined,
): Promise<Response> {
  if (id === undefined) {
    if (method !== "GET" && method !== "POST") return notAllowed();
    const body = method === "POST" ? await bodyOf(call.request) : undefined;
    const repoId = await repoIdOf(deps, owner, repo);
    return method === "GET"
      ? json(await KeysClient.asks(deps.collab, repoId))
      : json(await KeysClient.ask(deps.collab, repoId, body), 201);
  }
  if (!/^\d{1,16}$/.test(id)) return notFound();
  if (method !== "PUT" && method !== "DELETE") return notAllowed();
  const body = method === "PUT" ? await bodyOf(call.request) : undefined;
  const repoId = await repoIdOf(deps, owner, repo);
  if (method === "DELETE") {
    await KeysClient.decline(deps.collab, repoId, Number(id));
    return new Response(null, { status: 204 });
  }
  return json(await KeysClient.answer(deps.collab, repoId, Number(id), body));
}

export { routeRepoKeys };
