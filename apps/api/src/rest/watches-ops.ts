// REST v3's repository subscription (main's api/v3-mutes.ts): GitHub's
// `GET|PUT|DELETE /repos/:owner/:repo/subscription`. githost watches paths, not repositories, so
// a repository's subscription is the caller's mute of it, kept in their Inbox. Each route reads the
// repository as the caller first (the Repo's GET / on their seal: 404 for one they can't read, as
// main's metadata:read), so a mute only ever names a repository the caller reads. A narrowed token
// sees and changes only its own repositories' mutes (the Inbox's scope); the writes take a full
// credential (the Inbox's FULL_CREDENTIAL).
//
// Subrequests: the caller (CALLER_CALLS), then @githost/rest's watches functions (its BOUNDS, 3).
import { thingOf } from "@githost/github-shapes/notifications";
import { HttpError } from "@githost/lib/http-error";
import * as Overlaps from "@githost/rest/overlaps";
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

/**
 * A watch's definition as main's putWatch took it: `paths` (or one `path`), a list of globs, and
 * `ref`, a branch or full ref, null or absent for the default branch. The Repo judges the globs.
 */
function watchDefOf(body: Readonly<Record<string, unknown>>): {
  readonly ref: string | null;
  readonly paths: readonly string[];
} {
  const given = Array.isArray(body["paths"])
    ? (body["paths"] as unknown[])
    : body["path"] !== undefined
      ? [body["path"]]
      : [];
  if (given.length === 0 || !given.every((p) => typeof p === "string"))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "paths is required: a list of path globs (or one of run, commit, issue or pull_request, to be told once when it's done)",
    });
  const ref = body["ref"] ?? null;
  if (ref !== null && typeof ref !== "string")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "ref is a branch name or a full ref",
    });
  return { ref, paths: given };
}

/**
 * @route GET /api/v3/repos/:owner/:repo/watches
 * @route GET /api/v3/repos/:owner/:repo/watches/:id
 * @route PUT /api/v3/repos/:owner/:repo/watches/:id
 * @route DELETE /api/v3/repos/:owner/:repo/watches/:id
 */
async function watches(
  call: RestCall,
  owner: string,
  name: string,
  id: string | undefined,
): Promise<Response> {
  const method = call.request.method;
  if (id === undefined) {
    if (method !== "GET") return json({ message: "Method Not Allowed" }, 405);
    const deps = await depsOf(call, READ_METER);
    if (deps.viewer === undefined) throw unauthenticated();
    return json(await Watches.repoWatches(deps, owner, name));
  }
  if (method === "GET") {
    const deps = await depsOf(call, READ_METER);
    if (deps.viewer === undefined) throw unauthenticated();
    return json(await Watches.readRepoWatch(deps, owner, name, id));
  }
  if (method === "PUT") {
    const deps = await depsOf(call, WRITE_METER);
    if (deps.viewer === undefined) throw unauthenticated();
    const body = await bodyOf(call.request);
    const named = thingOf(body);
    if (named !== undefined) {
      if ("wrong" in named)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: named.wrong,
        });
      const why = body["why"];
      const once = await Watches.putRepoOnce(deps, owner, name, id, {
        thing: named.thing,
        why: typeof why === "string" ? why : "",
      });
      return json(once, "done" in once ? 200 : 201);
    }
    const def = watchDefOf(body);
    const put = await Watches.putRepoWatch(deps, owner, name, id, def);
    return json(put.watch, put.created ? 201 : 200);
  }
  if (method === "DELETE") {
    const deps = await depsOf(call, WRITE_METER);
    if (deps.viewer === undefined) throw unauthenticated();
    await Watches.deleteRepoWatch(deps, owner, name, id);
    return new Response(null, { status: 204 });
  }
  return json({ message: "Method Not Allowed" }, 405);
}

/**
 * @route GET /api/v3/repos/:owner/:repo/overlaps
 * Who else is changing these files (docs/api/overlaps.md): `x-githost-truncated: true` when more
 * work shares the paths than the answer holds.
 */
async function overlaps(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const q = call.url.searchParams;
  const given = (k: string): string | undefined => {
    const v = q.get(k);
    return v === null || v === "" ? undefined : v;
  };
  const path = (q.get("path") ?? "").replace(/^\/+|\/+$/g, "");
  const per = Number(q.get("per_page") ?? Number.NaN);
  const list = await Overlaps.listOverlaps(
    await depsOf(call, READ_METER),
    owner,
    name,
    {
      ref: given("ref"),
      path: path === "" ? undefined : path,
      perPage: Number.isFinite(per) && per >= 1 ? per : 50,
    },
  );
  const res = json(list.rows);
  if (list.truncated) res.headers.set("x-githost-truncated", "true");
  return res;
}

export {
  deleteSubscription,
  getSubscription,
  overlaps,
  putSubscription,
  watches,
};
