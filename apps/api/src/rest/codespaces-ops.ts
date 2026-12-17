// GitHub's Codespaces REST over githost's agents' machines (program#394; @githost/rest/codespaces says what a
// codespace is here, its name and its states):
//   GET  /api/v3/user/codespaces                          ?repository_id=&per_page=&cursor=: {total_count, codespaces}
//   GET  /api/v3/repos/:owner/:repo/codespaces            the same, for that repository
//   GET  /api/v3/user/codespaces/:name                    one; ?internal=true adds `connection`
//   POST /api/v3/user/codespaces/:name/start              its machine woken, the agent left asleep
//   POST /api/v3/user/codespaces/:name/stop               an asleep agent's machine down; 409 while it works
//   GET  /api/v3/user/codespaces/:name/machines           {total_count, machines}
//   GET  /api/v3/repos/:owner/:repo/codespaces/machines   the same, for a repository the caller reads
// Thin routes: the agent's Account decides who may. Subrequests: the caller (CALLER_CALLS), then rest's
// (its BOUNDS).
import * as Codespaces from "@githost/rest/codespaces";
import { HttpError } from "@githost/lib/http-error";
import { READ_METER, WRITE_METER, depsOf, type RestCall } from "./rest-ops.ts";
import { json, linkedResponse, pageQueryOf } from "./rest-http.ts";

const notAllowed = (): HttpError =>
  new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });

/** `?repository_id=`, a whole number, or null. */
function repositoryIdOf(url: URL): number | null {
  const raw = url.searchParams.get("repository_id");
  if (raw === null || raw === "") return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "repository_id must be a repository's id",
    });
  return id;
}

/** @route GET /api/v3/user/codespaces */
async function getUserCodespaces(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const id = repositoryIdOf(call.url);
  const page = await Codespaces.listOwnCodespaces(
    deps,
    pageQueryOf(call.url),
    id === null ? null : { id },
    Date.now(),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/codespaces */
async function getRepoCodespaces(
  call: RestCall,
  owner: string,
  repo: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Codespaces.listOwnCodespaces(
    deps,
    pageQueryOf(call.url),
    { owner, name: repo },
    Date.now(),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/user/codespaces/:name */
async function getCodespace(call: RestCall, name: string): Promise<Response> {
  // gh's `?internal=true`: with `connection`, the tunnel tokens minted for this reader.
  const internal = call.url.searchParams.get("internal") === "true";
  const res = json(
    await Codespaces.getOwnCodespace(
      await depsOf(call, READ_METER),
      name,
      Date.now(),
      internal,
    ),
  );
  if (internal) res.headers.set("cache-control", "no-store");
  return res;
}

/** @route POST /api/v3/user/codespaces/:name/start */
async function postStart(call: RestCall, name: string): Promise<Response> {
  return json(
    await Codespaces.actOnCodespace(
      await depsOf(call, WRITE_METER),
      name,
      "start",
      Date.now(),
    ),
  );
}

/** @route POST /api/v3/user/codespaces/:name/stop */
async function postStop(call: RestCall, name: string): Promise<Response> {
  return json(
    await Codespaces.actOnCodespace(
      await depsOf(call, WRITE_METER),
      name,
      "stop",
      Date.now(),
    ),
  );
}

/** @route GET /api/v3/user/codespaces/:name/machines */
async function getMachines(call: RestCall, name: string): Promise<Response> {
  return json(
    await Codespaces.codespaceMachines(
      await depsOf(call, READ_METER),
      name,
      Date.now(),
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/codespaces/machines */
async function getRepoMachines(
  call: RestCall,
  owner: string,
  repo: string,
): Promise<Response> {
  return json(
    await Codespaces.repoMachines(await depsOf(call, READ_METER), owner, repo),
  );
}

/**
 * The `/user/codespaces…` paths this serves, by their segments after `user` (`codespaces`, then a name
 * and an act); undefined for one it doesn't (`/user/codespaces/secrets…` is keys').
 */
async function routeUserCodespaces(
  call: RestCall,
  method: string,
  tail: readonly string[],
): Promise<Response | undefined> {
  const [name, act, ...more] = tail;
  if (name === undefined) {
    if (method !== "GET") throw notAllowed();
    return await getUserCodespaces(call);
  }
  if (name === "secrets" || name === "machines" || more.length > 0)
    return undefined;
  if (act === undefined) {
    if (method !== "GET") throw notAllowed();
    return await getCodespace(call, name);
  }
  if (act === "start" || act === "stop") {
    if (method !== "POST") throw notAllowed();
    return act === "start"
      ? await postStart(call, name)
      : await postStop(call, name);
  }
  if (act === "machines") {
    if (method !== "GET") throw notAllowed();
    return await getMachines(call, name);
  }
  return undefined;
}

/** `/repos/:owner/:repo/codespaces` and `…/machines`; undefined for any other path under it. */
async function routeRepoCodespaces(
  call: RestCall,
  method: string,
  owner: string,
  repo: string,
  tail: readonly string[],
): Promise<Response | undefined> {
  if (tail[0] !== "codespaces") return undefined;
  if (tail.length === 1 || (tail.length === 2 && tail[1] === "machines")) {
    if (method !== "GET") throw notAllowed();
    return tail.length === 1
      ? await getRepoCodespaces(call, owner, repo)
      : await getRepoMachines(call, owner, repo);
  }
  return undefined;
}

export { routeRepoCodespaces, routeUserCodespaces };
