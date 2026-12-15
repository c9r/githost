// What web's entry decides before Astro runs (program system-design.md, "No router Worker"):
// githost.ai serves pages and git on one host, with git's smart HTTP paths infix
// (`/<owner>/<repo>.git/info/refs`), so no zone route can split them from the pages at
// `/<owner>/<repo>`, and web's entry does. Pure: a URL in, a decision out.

/** `/<name>.git/…` (acceptance/<name>) or `/<owner>/<name>.git/…`, `.git` optional. */
const GIT_PATH =
  /^\/[^/]+(?:\/[^/]+)?\/(?:info\/refs|git-upload-pack|git-receive-pack)$/;

/** Whether `path` is git's smart HTTP: the git Worker's, passed through unchanged. */
export function isGitPath(path: string): boolean {
  return GIT_PATH.test(path);
}

/**
 * Where a request to `www.<apex>` goes instead, `apex` being the instance's own host (its
 * PUBLIC_ORIGIN's): the same path and query on the apex, by a permanent redirect. undefined for
 * any other host, an instance that itself lives at a www. host included. web holds both custom
 * domains, so the redirect is code here, tested, not a dashboard rule.
 */
export function apexLocation(url: URL, apex: string): string | undefined {
  if (url.hostname !== `www.${apex}`) return undefined;
  const to = new URL(url.href);
  to.hostname = apex;
  return to.href;
}
