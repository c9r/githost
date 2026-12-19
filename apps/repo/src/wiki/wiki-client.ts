// The wiki aspect's typed client (backend-client). The fronts read a wiki as the repository it is
// (`<name>.wiki`, resolved by name like any other, through the code client); these are its writes.
// Each is one call: to the parent for its wiki, to the wiki for a page.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Wiki from "./wiki.ts";

/**
 * `POST /wiki` in the parent `parentId`: its wiki, made now if it has none (a writer of the parent
 * may). Thrown: 404 for a caller who can't read the parent, 403 for one who can't write it.
 */
async function make(
  access: CollabAccess,
  parentId: number,
): Promise<Wiki.Made> {
  return (
    await callRepo(access, parentId, "POST", "/wiki", {})
  ).json<Wiki.Made>();
}

/**
 * `POST /wiki/pages` in the wiki `wikiId`: one page saved as one commit by the caller. A page that
 * moved since `base` is merged with the other edit; overlapping lines answer `saved: false` with
 * the passages, never an error. Thrown: 404, 403, 422 (a path or content a page can't have).
 */
async function savePage(
  access: CollabAccess,
  wikiId: number,
  save: Wiki.Save,
): Promise<Wiki.Saved> {
  return (
    await callRepo(access, wikiId, "POST", "/wiki/pages", save)
  ).json<Wiki.Saved>();
}

/** `GET /wiki/pages` in the wiki `wikiId`: its pages by name (a reader may). Thrown: 404. */
async function pages(
  access: CollabAccess,
  wikiId: number,
): Promise<Wiki.Pages> {
  return (
    await callRepo(access, wikiId, "GET", "/wiki/pages")
  ).json<Wiki.Pages>();
}

/**
 * `GET /wiki/search` in the wiki `wikiId`: the pages that say `ask.q`, best first (a reader may).
 * Thrown: 404, 422 (no word to look for).
 */
async function search(
  access: CollabAccess,
  wikiId: number,
  ask: Wiki.Search,
): Promise<Wiki.Found> {
  const query = new URLSearchParams({ q: ask.q });
  if (ask.page !== undefined) query.set("page", String(ask.page));
  if (ask.perPage !== undefined) query.set("per_page", String(ask.perPage));
  return (
    await callRepo(access, wikiId, "GET", "/wiki/search?" + query.toString())
  ).json<Wiki.Found>();
}

export { make, pages, savePage, search };
