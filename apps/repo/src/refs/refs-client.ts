// The refs aspect's typed client (backend-client): `GET /refs` on the repository's object
// `r<repoId>`, a page of refs under a prefix, by name. The caller passes the seal it acts with,
// or none for an anonymous read; contents:read is the object's to check.
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "./refs.ts";

/** `GET /refs?prefix=&after=&limit=`: refs under `prefix`, by name, from after `after`. */
async function listRefs(
  access: CollabAccess,
  repoId: number,
  q: Refs.ListQuery,
): Promise<Repo.Page<Refs.Val>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/refs" +
        query({
          prefix: q.prefix,
          after: q.after === "" ? null : q.after,
          limit: q.limit,
        }),
    )
  ).json<Repo.Page<Refs.Val>>();
}

/**
 * A branch's tip, or undefined when there's no such branch: one call. The page from the branch's
 * full name holds it first when it exists, since no other name under that prefix sorts before it.
 */
async function branchTip(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<Repo.Oid | undefined> {
  const name = "refs/heads/" + branch;
  const page = await listRefs(access, repoId, {
    prefix: name,
    after: "",
    limit: 1,
  });
  const first = page.items[0];
  return first !== undefined && first.name === name ? first.oid : undefined;
}

export { branchTip, listRefs as list };
