// A repository's mirror (Repo's `/mirror`, mirror-http.ts): githost's own push of its default branch and
// v* tags to a remote, through a saved key given to the mirror. Repo decides who may: its admins, and a
// person who chose to for setting one up.
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as MirrorClient from "@githost/repo/mirror-client";
import { signedIn } from "@githost/rest/names";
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

/** A body's string field, or "" (Repo says what's wrong with it). */
const field = (body: unknown, name: string): string => {
  const v: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  return typeof v === "string" ? v : "";
};

/**
 * @route /api/repos/:owner/:repo/mirror, and /push below it
 */
async function routeRepoMirror(
  call: RestCall,
  method: string,
  owner: string,
  repo: string,
  rest: readonly string[],
): Promise<Response> {
  const [area, ...more] = rest;
  if (more.length > 0 || (area !== undefined && area !== "push"))
    return notFound();
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  const repoId = (await repoByName(deps.directory, owner, repo))?.id;
  if (repoId === undefined) return notFound();
  if (area === "push") {
    if (method !== "POST") return notAllowed();
    return json(await MirrorClient.pushNow(deps.collab, repoId), 202);
  }
  switch (method) {
    case "GET":
      return json(await MirrorClient.view(deps.collab, repoId));
    case "PUT": {
      const body = await bodyOf(call.request);
      const { view, created } = await MirrorClient.put(deps.collab, repoId, {
        remote: field(body, "remote"),
        key: field(body, "key"),
      });
      return json(view, created ? 201 : 200);
    }
    case "DELETE":
      await MirrorClient.remove(deps.collab, repoId);
      return new Response(null, { status: 204 });
    default:
      return notAllowed();
  }
}

export { routeRepoMirror };
