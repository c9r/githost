// A repository by `owner/name` as the viewer may know it: found, and readable by them. The directory
// finds any repository by name, private ones too, and a repository's issue search answers a reader
// who can't see it with nothing rather than a refusal, so a page that said "has no issues" would tell
// them a private repository exists. The Repo answers first (as the repository pages and REST's
// getRepo do): one it refuses is answered exactly as one that isn't there.
//
// Bounds, in subrequests: the directory (1), then the Repo (1) when the name is found: at most 2.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as RepoClient from "@githost/repo/repo-client";
import type { Services } from "../services/request";

/** The repository, or undefined when there's none by that name or the viewer can't read it. */
export async function readableRepo(
  s: Services,
  owner: string,
  name: string,
): Promise<DirectoryRepo | undefined> {
  s.budget.spend("directory repo by name");
  const [e, d] = await Promise.all([
    s.env(),
    s.directory().then((dir) => repoByName(dir, owner, name)),
  ]);
  if (d === undefined) return undefined;
  try {
    await s.withSeal((on) => {
      s.budget.spend("repo view");
      return RepoClient.get(
        { RepoDomain: e.RepoDomain, token: on ?? undefined },
        d.id,
      );
    });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 404 || err.status === 403))
      return undefined;
    throw err;
  }
  return d;
}
