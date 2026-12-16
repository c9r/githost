// mirror user (KeysClient.mirrorKey) is here, the key refuses: a push without its key's say-so never
// What a mirror's push needs from the keys, one call. The key is the keys object's say-so
// (KeysClient.mirrorKey): only this repository's own key, and only while it's given to the mirror; taken
// away, the next push doesn't start and the door's next use fails.
import type { MirrorKey } from "@githost/engine/contract";
import type * as Repo from "../repo/repo.ts";

/** The saved key `name` as a push takes it, and who gave it to the mirror; null unless it's given to the mirror now. */
async function mirrorKeyOf(
  _context: Repo.Context,
  _name: string,
): Promise<{ readonly key: MirrorKey; readonly givenBy: number } | null> {
  return await Promise.reject(
    new Error("a key can't be given to the mirror here yet"),
  );
}

export { mirrorKeyOf };
