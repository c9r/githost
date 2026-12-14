// Watches (githost's own; docs/api/record.md "Watches"; watches/store.ts): a principal's path
// globs on one ref, rung once as a notification (reason `watch`) when someone else's push changes
// a match, then held until that thread is read.
//
// - PUT and DELETE /repos/:o/:r/watches/:id: the Repo DO (the index) then the caller's Inbox DO
//   (their list): authorize + 2.
// - GET /repos/:o/:r/watches[/:id]: the caller's watches in this repository, one Repo DO read.
// - GET /user/watches: the caller's watches everywhere, with when each last rang: one Inbox read.
import type { RepoRef } from "../events/emit";
import type { InboxWatch } from "../events/inbox";
import { tokenScope } from "../auth/can";
import { inboxStub } from "../events/notify";
import { linkNext, pageOf, perPage } from "../events/paging";
import { repositoryObject } from "../hooks/store";
import {
  fullRef,
  normalizeGlob,
  validId,
  WATCH_GLOBS,
  type Watch,
} from "../watches/store";
import { iso } from "./shapes";
import {
  ghBody,
  ghFail,
  ghJson,
  routeRepo,
  type Route,
  type V3Ctx,
} from "./v3";

const R = "/repos/:owner/:repo";

/** A repository route's caller must be someone: a watch is theirs. */
function signedIn(c: V3Ctx): string {
  if (c.subject.type === "Anonymous" || c.subject.id === null)
    ghFail(401, "Requires authentication");
  return c.subject.login;
}

function idOf(c: V3Ctx): string {
  const id = c.params.id ?? "";
  return validId(id)
    ? id
    : ghFail(
        422,
        "a watch's id is 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit",
        {
          errors: [{ resource: "Watch", field: "id", code: "invalid" }],
        },
      );
}

/** The repository as threads and the Inbox's list carry it. */
const repoRefOf = (c: V3Ctx): RepoRef => ({
  id: c.policy!.id,
  full_name: routeRepo(c).full,
  visibility: c.policy!.visibility,
});

const branchOf = (ref: string | null) =>
  ref !== null && ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : null;

/** A watch as the API answers it. */
function watchOut(
  origin: string,
  repo: RepoRef,
  w: Pick<Watch, "id" | "ref" | "paths" | "created_at" | "updated_at">,
  lastRang: number | undefined,
) {
  const [owner = "acceptance", name = repo.full_name] = repo.full_name.includes(
    "/",
  )
    ? repo.full_name.split("/", 2)
    : ["acceptance", repo.full_name];
  return {
    id: w.id,
    url: `${origin}/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/watches/${encodeURIComponent(w.id)}`,
    repository: repositoryObject(
      repo.id,
      owner,
      name,
      repo.visibility,
      origin,
      repo.owner_type,
    ),
    paths: w.paths,
    /** null: the default branch, whichever it is when a push arrives. */
    ref: w.ref,
    branch: branchOf(w.ref),
    created_at: iso(w.created_at),
    updated_at: iso(w.updated_at),
    last_rang_at: iso(lastRang),
  };
}

async function putWatch(c: V3Ctx): Promise<Response> {
  const login = signedIn(c);
  const id = idOf(c);
  const body = await ghBody(c.req);
  const given = Array.isArray(body.paths)
    ? (body.paths as unknown[])
    : body.path !== undefined
      ? [body.path]
      : [];
  if (given.length === 0 || given.length > WATCH_GLOBS)
    ghFail(422, `paths is required: 1 to ${WATCH_GLOBS} path globs`, {
      errors: [{ resource: "Watch", field: "paths", code: "missing_field" }],
    });
  const paths = given.map(normalizeGlob);
  const bad = given.find((_, i) => paths[i] === null);
  if (bad !== undefined)
    ghFail(422, `not a path glob: ${JSON.stringify(bad)}`, {
      errors: [{ resource: "Watch", field: "paths", code: "invalid" }],
    });
  if (
    body.ref !== undefined &&
    body.ref !== null &&
    (typeof body.ref !== "string" || /[\s\0\\]|\.\./.test(body.ref))
  )
    ghFail(422, "ref is a branch name or a full ref", {
      errors: [{ resource: "Watch", field: "ref", code: "invalid" }],
    });
  const ref = fullRef(body.ref as string | null | undefined);
  const out = await c.repo.watchPut(
    login,
    id,
    ref,
    paths.filter((p): p is string => p !== null),
  );
  if ("error" in out) return ghFail(out.status, out.error);
  const repo = repoRefOf(c);
  const lastRang = await inboxStub(c.env, login).putWatch({
    repo,
    id,
    ref: out.ok.ref,
    paths: out.ok.paths,
    created_at: out.ok.created_at,
    updated_at: out.ok.updated_at,
  });
  return ghJson(
    watchOut(c.origin, repo, out.ok, lastRang),
    out.created ? 201 : 200,
  );
}

async function deleteWatch(c: V3Ctx): Promise<Response> {
  const login = signedIn(c);
  const id = idOf(c);
  const had = await c.repo.watchRemove(login, id);
  await inboxStub(c.env, login).removeWatch(routeRepo(c).full, id);
  return had ? new Response(null, { status: 204 }) : ghFail(404, "Not Found");
}

async function listHere(c: V3Ctx, one: boolean): Promise<Response> {
  const login = signedIn(c);
  const id = one ? idOf(c) : null;
  const ws = await c.repo.watchesOf(login, id);
  const repo = repoRefOf(c);
  // last_rang_at is the Inbox's: GET /user/watches has it; here it's left out rather than read.
  const shaped = ws.map((w) => {
    const { last_rang_at: _, ...rest } = watchOut(c.origin, repo, w, undefined);
    return rest;
  });
  if (!one) return ghJson(shaped);
  const [w] = shaped;
  return w !== undefined ? ghJson(w) : ghFail(404, "Not Found");
}

async function listMine(c: V3Ctx): Promise<Response> {
  const n = perPage(c.url, 30);
  const page = pageOf(c.url);
  // A fine-grained token limited to some repositories lists only their watches, like every list.
  const ws = (await inboxStub(c.env, c.subject.login).watches(
    n,
    page,
    tokenScope(c.subject.token),
  )) as InboxWatch[];
  return ghJson(
    ws.map((w) => watchOut(c.origin, w.repo, w, w.last_rang_at)),
    200,
    ws.length === n ? linkNext(c.url, "page", String(page + 1)) : {},
  );
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/watches`,
    action: "contents:read",
    handler: (c) => listHere(c, false),
  },
  {
    method: "GET",
    pattern: `${R}/watches/:id`,
    action: "contents:read",
    handler: (c) => listHere(c, true),
  },
  {
    method: "PUT",
    pattern: `${R}/watches/:id`,
    action: "contents:read",
    handler: putWatch,
  },
  {
    method: "DELETE",
    pattern: `${R}/watches/:id`,
    action: "contents:read",
    handler: deleteWatch,
  },
  {
    method: "GET",
    pattern: "/user/watches",
    action: "user",
    handler: listMine,
  },
];
