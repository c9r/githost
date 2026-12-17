// The Projects pages' calls to repo's Project Domain (GitHub's Projects v2, `p<id>`), as onRepo
// makes the collaboration pages' (lib/repo/collab.ts): each one subrequest, spent on the page's
// budget as it's made, carrying the viewer's seal through services.withSeal.

import type { ProjectAccess } from "@githost/repo/projects";
import type { Services } from "../services/request";

/**
 * `call` against a Project with the viewer's seal (none for a stranger), counted as `what` on the
 * page's budget. A grant refusal re-makes it with a fresh seal (services.withSeal), counted again.
 */
export async function onProject<T>(
  s: Services,
  what: string,
  call: (access: ProjectAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return call({ ProjectDomain: e.ProjectDomain, token: on ?? undefined });
  });
}
