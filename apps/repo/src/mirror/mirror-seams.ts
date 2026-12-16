// object's say-so (KeysClient.mirrorKey): only this repository's own key, and only while it's given to the
// What a mirror's push needs from the keys, one call. The key is the keys object's say-so
// (KeysClient.mirrorKey): only this repository's own key, and only while it's given to the mirror; taken
// away, the next push doesn't start and the door's next use fails.
import type { MirrorKey } from "@githost/engine/contract";
import * as KeysClient from "../keys/keys-client.ts";
import * as KeysTold from "../keys/keys-told.ts";
import type * as Repo from "../repo/repo.ts";

/** The saved key `name` as a push takes it, and who gave it to the mirror; null unless it's given to the mirror now. */
async function mirrorKeyOf(
  context: Repo.Context,
  name: string,
): Promise<{ readonly key: MirrorKey; readonly givenBy: number } | null> {
  const { repoId } = context.entity;
  const { key, givenBy } = await KeysClient.mirrorKey(
    await KeysTold.accessOf(context),
    { repoId },
    name,
  );
  if (key === null || givenBy === null) return null;
  return {
    key: {
      key: key.key,
      name: key.name,
      shape: { ...key.shape },
      hosts: [...key.hosts],
    },
    givenBy,
  };
}

export { mirrorKeyOf };
