// A repository's mirror (program projects/keys/notebooks/mirror.md; Repo's mirror aspect), as its Settings ›
// Mirror page reads and changes it, with the viewer's seal: where it pushes, the saved key it pushes with and
// whose that is, and its last push. Repo decides who may (members:admin; setting it up, the key's giver alone).
//
// Bounds, in subrequests: readMirror 3 (the mirror, then the keys and the names, at once); setMirror,
// removeMirror and pushMirror 1.
import { namedByIds } from "@githost/directory/read";
import type * as Mirror from "@githost/repo/mirror";
import * as MirrorClient from "@githost/repo/mirror-client";
import * as KeysClient from "@githost/repo/keys-repo-client";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

type Access = Parameters<typeof MirrorClient.view>[0];

async function onRepo<T>(
  s: Services,
  what: string,
  f: (access: Access) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

export interface MirrorPage {
  readonly remote: Mirror.Remote;
  /** The saved key it pushes with, and its number here (undefined when there's no key by that name now). */
  readonly key: { readonly name: string; readonly number: number | undefined };
  /** Whether that key is given to the mirror now: taken away, or given again by someone else, no push starts. */
  readonly keyGiven: boolean;
  readonly refs: readonly string[];
  /** Who set it up: the key's giver, the one person who can change where it pushes. */
  readonly setBy: string | undefined;
  readonly setByViewer: boolean;
  readonly setAt: number;
  readonly lastPush: Mirror.LastPush | null;
  readonly pending: boolean;
}

/** The mirror, or null when there's none (3: the mirror, then the keys and the names, at once). */
export async function readMirror(
  s: Services,
  r: FoundRepo,
): Promise<MirrorPage | null> {
  const m = await onRepo(s, "repo mirror", (a) =>
    MirrorClient.view(a, r.repoId),
  );
  if (m === null) return null;
  const ids = [m.setBy];
  const [keys, named] = await Promise.all([
    onRepo(s, "repo keys", (a) => KeysClient.list(a, r.repoId)),
    (async () => {
      s.budget.spend("directory names by id");
      return namedByIds(await s.directory(), ids);
    })(),
  ]);
  const login = (id: number) =>
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login;
  return {
    remote: m.remote,
    key: {
      name: m.key.name,
      number: keys.keys.find((k) => k.name === m.key.name)?.number,
    },
    keyGiven: keys.keys.some(
      (k) =>
        k.name === m.key.name &&
        k.mirror !== null &&
        k.mirror.givenBy === m.setBy,
    ),
    refs: m.refs,
    setBy: login(m.setBy),
    setByViewer: m.setBy === s.viewerId,
    setAt: m.setAt,
    lastPush: m.lastPush,
    pending: m.pending,
  };
}

/** Set it up, or point it somewhere else: the key's giver alone (1). */
export const setMirror = (
  s: Services,
  r: FoundRepo,
  body: Mirror.PutBody,
): Promise<unknown> =>
  onRepo(s, "repo set mirror", (a) => MirrorClient.put(a, r.repoId, body));

/** Stop mirroring (1). */
export const removeMirror = (s: Services, r: FoundRepo): Promise<void> =>
  onRepo(s, "repo remove mirror", (a) => MirrorClient.remove(a, r.repoId));

/** Push it now rather than after the next push here (1). */
export const pushMirror = (s: Services, r: FoundRepo): Promise<unknown> =>
  onRepo(s, "repo push mirror", (a) => MirrorClient.pushNow(a, r.repoId));
