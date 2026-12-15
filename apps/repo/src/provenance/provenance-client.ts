// The provenance aspect's typed client (backend-client): one function per route in
// provenance-routes.ts, each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Provenance from "./provenance.ts";

/** `POST /provenance/sessions`: attach `session` to `commits`, or the refusal naming the ones at fault. */
async function attachSessions(
  access: CollabAccess,
  repoId: number,
  commits: readonly string[],
  session: string,
): Promise<Provenance.AttachAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/provenance/sessions", {
      commits,
      session,
    })
  ).json<Provenance.AttachAnswer>();
}

export { attachSessions };
