// GET /api/user/decisions?state=open&per_page=30&page=1 (docs/api/record.md "Decisions asked of
// you"): every open decision whose `for:` names the caller, in every repository the caller may
// read, oldest asked first: `{items: [{repo, path, page, project, title, for, asked_by, recommend,
// options, updated}], total}`. Decisions with no `for:` aren't anyone's here.
//
// Each repository's record pass feeds the caller's Inbox DO (repo/record-feed.ts); this reads it
// once. Readability is decided now, not when the decision was written: the caller's readable
// repositories (the credential check and one home Tenant call, readableEach) name the ids the
// Inbox may answer from, and their current names. So a repository the caller lost, or that was
// deleted, shows nothing, and a renamed one shows its new name.
//
// The Inbox names the repositories holding open decisions asked of the caller (at most
// MAX_DECISION_REPOS), and the home Tenant says which of those the caller reads, in one call. Past
// that many repositories the answer says so: `incomplete_results` is true.
//
// Subrequests: authenticate + the Inbox DO 1 (which repositories) + the home Tenant (readableEach,
// narrowed to them) + the Inbox DO 1 (the page), fixed.
import { ACCEPTANCE_ORG } from "../accounts/names";
import { MAX_READABLE_PAGE, readableEach } from "../auth/readable";
import { type Env, json, publicOrigin } from "../env";
import { handleOf } from "../events/emit";
import { inboxStub } from "../events/notify";
import { pageOf, perPage } from "../events/paging";
import type { DecisionCard } from "../repo/record-feed";

/** Repositories with open decisions asked of one caller that one answer looks in: past it, `incomplete_results`. */
export const MAX_DECISION_REPOS = MAX_READABLE_PAGE;

/** One decision asked of the caller, as the list answers it. */
export type AskedDecision = DecisionCard & {
  /** The repository's API name (`<name>` for the acceptance org's). */
  repo: string;
  path: string;
  /** The decision's page in the UI. */
  page: string;
};

/** The decision page's URL: /<owner>/<repo>/decisions/<path>, each segment encoded. */
export function decisionPage(
  origin: string,
  fullName: string,
  path: string,
): string {
  const full = fullName.includes("/")
    ? fullName
    : `${ACCEPTANCE_ORG}/${fullName}`;
  const seg = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  return `${origin}/${seg(full)}/decisions/${seg(path)}`;
}

export async function userDecisions(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const state = url.searchParams.get("state") ?? "open";
  if (state !== "open")
    return json(
      { error: "state must be open: only open decisions are asked of anyone" },
      422,
    );
  const per = perPage(url, 30);
  const page = pageOf(url);
  let asked: { ids: number[]; more: boolean } = { ids: [], more: false };
  const readable = await readableEach(env, req, ["contents:read"], {
    limit: MAX_DECISION_REPOS,
    ids: async (who) => {
      if (who.type === "Anonymous") return [];
      asked = await inboxStub(env, who.login).decisionRepos(MAX_DECISION_REPOS);
      return asked.ids;
    },
  });
  const s = readable.subject;
  if (s.type === "Anonymous")
    return json({ error: "authentication required" }, 401);
  const names = new Map<number, string>();
  for (const r of readable.repos["contents:read"] ?? [])
    if (r.id !== undefined) names.set(r.id, r.full_name);
  const got = await inboxStub(env, s.login).decisionsFor(
    [...names.keys()],
    per,
    page,
  );
  const origin = publicOrigin(env, url);
  const items: AskedDecision[] = [];
  for (const d of got.items) {
    const full = names.get(d.repo_id);
    if (full === undefined) continue;
    items.push({
      repo: handleOf(full),
      path: d.path,
      page: decisionPage(origin, full, d.path),
      ...d.card,
    });
  }
  return json({ items, total: got.total, incomplete_results: asked.more });
}
