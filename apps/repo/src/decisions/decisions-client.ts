// The decisions aspect's typed client (backend-client): one function per route in
// decisions-routes.ts, each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Decisions from "./decisions.ts";

/** `GET /decisions`: `holder` an account id or "me". */
async function listDecisions(
  access: CollabAccess,
  repoId: number,
  filter: {
    readonly state?: "open" | "closed" | "all" | undefined;
    readonly holder?: number | "me" | undefined;
    readonly kind?: Decisions.Kind | undefined;
    readonly subject?: number | undefined;
    readonly page?: number | undefined;
    readonly perPage?: number | undefined;
  } = {},
): Promise<Decisions.Page> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/decisions" +
        query({
          state: filter.state ?? null,
          for: filter.holder ?? null,
          kind: filter.kind ?? null,
          subject: filter.subject ?? null,
          page: filter.page ?? null,
          per_page: filter.perPage ?? null,
        }),
    )
  ).json<Decisions.Page>();
}

/** `GET /decisions/:id`. */
async function readDecision(
  access: CollabAccess,
  repoId: number,
  id: number,
): Promise<Decisions.Read> {
  return (
    await callRepo(access, repoId, "GET", "/decisions/" + seg(id))
  ).json<Decisions.Read>();
}

/** `POST /decisions`. */
async function askDecision(
  access: CollabAccess,
  repoId: number,
  ask: Decisions.Ask,
): Promise<Decisions.Read> {
  return (
    await callRepo(access, repoId, "POST", "/decisions", ask)
  ).json<Decisions.Read>();
}

/** `POST /decisions/:id`. */
async function actOnDecision(
  access: CollabAccess,
  repoId: number,
  id: number,
  act: Decisions.ActInput,
): Promise<Decisions.Read> {
  return (
    await callRepo(access, repoId, "POST", "/decisions/" + seg(id), act)
  ).json<Decisions.Read>();
}

export { listDecisions, readDecision, askDecision, actOnDecision };
