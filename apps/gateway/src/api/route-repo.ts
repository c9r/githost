// A repository route's names (V3Ctx.full), on their own so modules that api/v3.ts imports
// (pulls/protection.ts) can read them without importing api/v3.ts back at load time.
import type { RepoName } from "../accounts/names";
import type { V3Ctx } from "./v3";

/**
 * A repository route's names. Repository routes always have them (repoContext); a handler that
 * reaches here without them was routed wrong, which is a bug, not a request to answer.
 */
export function routeRepo(c: Pick<V3Ctx, "full">): RepoName {
  if (c.full === undefined)
    throw new Error("a repository route without a repository");
  return c.full;
}
