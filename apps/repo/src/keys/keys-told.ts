// What a repository tells its keys' object as it changes hands and as it's purged, from Repo's sagas
// (repo/repo-actor.ts). Each is the same when it's said again, so a step that failed is only repeated. Each says
// the act that did it (`cause`), for the audit log.
import type * as Audit from "@githost/lib/audit";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as KeysClient from "./keys-client.ts";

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

/** Its keys go for good. */
async function tellPurged(
  context: Repo.Context,
  cause: Audit.Cause | null,
): Promise<void> {
  const { repoId } = context.entity;
  await KeysClient.forget(await accessOf(context), { repoId }, cause);
}

export { tellMoved, tellPurged };
