// Repository names in search. Search keys everything by the repository's handle, platform's
// short name (accounts/names.ts): `<name>` for the acceptance org's repositories, `owner/name` for
// everyone else's. These turn handles into GitHub's owner/name shapes and back.
import { ACCEPTANCE_ORG, parseRepo, repoHtmlUrl } from "../accounts/names";

/** `owner/name` for a handle. */
export const fullOf = (handle: string): string =>
  handle.includes("/") ? handle : `${ACCEPTANCE_ORG}/${handle}`;

/** The handle for `owner/name` (or a handle already). */
export const handleOf = (full: string): string => {
  const i = full.indexOf("/");
  return i >= 0 && full.slice(0, i).toLowerCase() === ACCEPTANCE_ORG
    ? full.slice(i + 1)
    : full;
};

/** A handle's owner and name, as written: fullOf's answer always has its slash. */
const halves = (handle: string): { owner: string; name: string } => {
  const [owner, name] = fullOf(handle).split("/");
  if (owner === undefined || name === undefined)
    throw new Error(`not a repository handle: ${handle}`);
  return { owner, name };
};

/** The owner's login, as written in the handle. */
export const ownerOf = (handle: string): string => halves(handle).owner;

/** The handle a `repo:` qualifier names (`name` means the acceptance org's), or null if malformed. */
export const qualifierHandle = (v: string): string | null => {
  const r = parseRepo(v);
  return r !== undefined ? r.handle : null;
};

const segs = (handle: string) =>
  fullOf(handle).split("/").map(encodeURIComponent).join("/");

/** `<origin>/api/v3/repos/<owner>/<name>`. */
export const apiUrl = (origin: string, handle: string): string =>
  `${origin}/api/v3/repos/${segs(handle)}`;

/** The repository's page in the UI (accounts/names.ts repoHtmlUrl, `/<owner>/<name>`). Every html_url search returns starts here. */
export const htmlUrl = (origin: string, handle: string): string => {
  return repoHtmlUrl(origin, halves(handle));
};

/** A file at a commit in the UI: the blob page, `…/blob?ref=<ref>&path=<path>` (apps/web's blobPath). */
export const blobUrl = (
  origin: string,
  handle: string,
  ref: string,
  path: string,
): string =>
  `${htmlUrl(origin, handle)}/blob?${new URLSearchParams({ ref, path }).toString()}`;

/** GitHub's minimal repository object in search results. */
export function repoObject(origin: string, handle: string) {
  const full = fullOf(handle);
  const { owner, name } = halves(handle);
  return {
    name,
    full_name: full,
    private: true,
    visibility: "private",
    owner: {
      login: owner,
      type: owner.toLowerCase() === ACCEPTANCE_ORG ? "Organization" : "User",
    },
    html_url: htmlUrl(origin, handle),
    url: apiUrl(origin, handle),
    fork: false,
  };
}
