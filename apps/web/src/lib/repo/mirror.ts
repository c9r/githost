// A repository's mirror (program projects/keys/notebooks/mirror.md; Repo's mirror aspect), as its Settings ›
// Mirror page reads and changes it, with the viewer's seal: where it pushes, the saved key it pushes with and
// whose that is, and its last push. Repo decides who may (members:admin; setting it up, the key's giver alone).
//
// Bounds, in subrequests: readMirror 3 (the mirror, the key it pushes with, the names, in turn); setMirror,
// removeMirror and pushMirror 1.
import { namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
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

/** Who gave or took back a key: their login, or undefined for someone the directory has no more. */
export interface KeyWho {
  readonly by: string | undefined;
  readonly byViewer: boolean;
}

export interface MirrorPage {
  readonly remote: Mirror.Remote;
  /** The saved key it pushes with, and its number here (undefined when there's no key by that name now). */
  readonly key: { readonly name: string; readonly number: number | undefined };
  /**
   * Whether that key is given to the mirror by whoever set it up: "given"; "taken" back (`who`, when the record says);
   * "other", given again by someone else, who alone can set it up now; or "gone", no key by that name. Else no push starts.
   */
  readonly keyState:
    | { readonly kind: "given" }
    | { readonly kind: "gone" }
    | { readonly kind: "taken"; readonly who?: KeyWho | undefined }
    | ({ readonly kind: "other" } & KeyWho);
  readonly refs: readonly string[];
  /** Who set it up: the key's giver, the one person who can change where it pushes. */
  readonly setBy: string | undefined;
  readonly setByViewer: boolean;
  readonly setAt: number;
  readonly lastPush: Mirror.LastPush | null;
  readonly pending: boolean;
}

/**
 * The mirror, or null when there's none (3, in turn: the mirror, the key it pushes with, then the names of
 * its setter and of whoever gave or took back that key).
 */
export async function readMirror(
  s: Services,
  r: FoundRepo,
): Promise<MirrorPage | null> {
  const m = await onRepo(s, "repo mirror", (a) =>
    MirrorClient.view(a, r.repoId),
  );
  if (m === null) return null;
  const k = await onRepo(s, "repo key", (a) =>
    KeysClient.viewNamed(a, r.repoId, m.key.name),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });
  const takenBy =
    k !== undefined && k.mirror === null && k.taken?.who.kind === "mirror"
      ? k.taken.by
      : null;
  const ids = [
    m.setBy,
    ...(k?.mirror === null || k === undefined ? [] : [k.mirror.givenBy]),
    ...(takenBy === null ? [] : [takenBy]),
  ];
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), ids);
  const login = (id: number) =>
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login;
  const who = (id: number) => ({
    by: login(id),
    byViewer: id === s.viewerId,
  });
  return {
    remote: m.remote,
    key: { name: m.key.name, number: k?.number },
    keyState:
      k === undefined
        ? { kind: "gone" }
        : k.mirror === null
          ? {
              kind: "taken",
              ...(takenBy === null ? {} : { who: who(takenBy) }),
            }
          : k.mirror.givenBy === m.setBy
            ? { kind: "given" }
            : { kind: "other", ...who(k.mirror.givenBy) },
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
