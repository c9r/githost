// A repository page's first read: the repository (lib/repo/read.ts readRepo), with the page's
// answers for what it can't show. A name it no longer goes by redirects to the same page under the
// new one; a repository the viewer may not see is the not-found page (load(), lib/page.ts).

import type { AstroGlobal } from "astro";
import { load } from "../page";
import { readRepo, type RepoRead } from "./read";

export type FoundRepo = Extract<RepoRead, { moved: false }>;

export async function repoPage(
  Astro: AstroGlobal,
  handle: string,
): Promise<FoundRepo | Response> {
  const r = await load(Astro, () => readRepo(Astro.locals.services, handle));
  if (r instanceof Response || !r.moved) return r;
  // /<owner>/<name>/<rest>: the same page and query under the new name.
  const rest = Astro.url.pathname.split("/").slice(3).join("/");
  const to = `/${r.fullName}${rest === "" ? "" : `/${rest}`}${Astro.url.search}`;
  return Astro.redirect(to, 301);
}
