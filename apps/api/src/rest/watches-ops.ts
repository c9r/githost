// REST v3's repository subscription (main's api/v3-mutes.ts): GitHub's
// `GET|PUT|DELETE /repos/:owner/:repo/subscription`. githost watches paths, not repositories, so
// a repository's subscription is the caller's mute of it, kept in their Inbox. Each route reads the
// repository as the caller first (the Repo's GET / on their seal: 404 for one they can't read, as
// main's metadata:read), so a mute only ever names a repository the caller reads. A narrowed token
// sees and changes only its own repositories' mutes (the Inbox's scope); the writes take a full
// credential (the Inbox's FULL_CREDENTIAL).
//
// Subrequests: the caller (CALLER_CALLS), then @githost/rest's watches functions (its BOUNDS, 3).
import { HttpError } from "@githost/lib/http-error";
import * as Watches from "@githost/rest/watches";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json } from "./rest-http.ts";

const unauthenticated = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "Requires authentication",
  });

/** `{ignored?}`: a boolean, false when absent (main's ignoredOf); 422 for anything else. */
function ignoredOf(body: Readonly<Record<string, unknown>>): boolean {
  const v = body["ignored"] ?? false;
  if (typeof v !== "boolean")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "ignored must be a boolean",
    });
  return v;
}

/** @route GET /api/v3/repos/:owner/:repo/subscription */
async function getSubscription(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  if (deps.viewer === undefined) throw unauthenticated();
  return json(await Watches.getRepoSubscription(deps, owner, name));
}

/** @route PUT /api/v3/repos/:owner/:repo/subscription */
async function putSubscription(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined) throw unauthenticated();
  return json(
    await Watches.setRepoSubscription(deps, owner, name, ignoredOf(body)),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/subscription */
async function deleteSubscription(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined) throw unauthenticated();
  await Watches.deleteRepoSubscription(deps, owner, name);
  return new Response(null, { status: 204 });
}

export { deleteSubscription, getSubscription, putSubscription };
