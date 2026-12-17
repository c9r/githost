// What a repository tells its keys' object as it changes hands and as it's purged, from Repo's sagas
// (repo/repo-actor.ts). Each is the same when it's said again, so a step that failed is only repeated. Each says
// the act that did it (`cause`), for the audit log.
import type * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as KeysClient from "./keys-client.ts";

/** Repo's own call to its keys' object, as a service with nobody behind it. */
const accessOf = async (context: Repo.Context): Promise<KeysClient.Access> => ({
  KeysDomain: context.env.KeysDomain,
  token: await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "keys", anonymous: true },
    rid: crypto.randomUUID(),
  }),
});

/** Whose the repository is now: every use given before its last transfer ends. */
async function tellMoved(
  context: Repo.Context,
  cause: Audit.Cause | null,
): Promise<void> {
  const { repoId, tenantId, generation } = context.entity;
  await KeysClient.moved(
    await accessOf(context),
    { repoId },
    { tenantId, generation },
    cause,
  );
}

/**
 * Its keys go for good. False: their audit log's copies haven't all reached the owner's Tenant yet
 * (409 `audit-not-sent`), so ask again.
 */
async function tellPurged(
  context: Repo.Context,
  cause: Audit.Cause | null,
): Promise<boolean> {
  const { repoId } = context.entity;
  try {
    await KeysClient.forget(await accessOf(context), { repoId }, cause);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.type === "audit-not-sent")
      return false;
    throw error;
  }
}

export { accessOf, tellMoved, tellPurged };
