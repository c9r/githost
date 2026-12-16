// The push hooks aspect's typed client (backend-client): one function per route in
// pushhooks-routes.ts, each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type { Listing } from "./pushhooks.ts";

/** `GET /push-hooks?per_page=&before=`: the registration, the day's count, a page of runs. */
async function listPushHooks(
  access: CollabAccess,
  repoId: number,
  page: { readonly perPage?: number; readonly before?: number },
): Promise<Listing> {
  const q = new URLSearchParams();
  if (page.perPage !== undefined) q.set("per_page", String(page.perPage));
  if (page.before !== undefined) q.set("before", String(page.before));
  const s = q.toString();
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/push-hooks" + (s === "" ? "" : "?" + s),
    )
  ).json<Listing>();
}

export { listPushHooks };
