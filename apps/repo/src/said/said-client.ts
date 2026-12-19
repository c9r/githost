// The said aspect's typed client (backend-client): one function per route in said-routes.ts, each one
// call to `r<repoId>`, on issues-client.ts's callRepo.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { HttpError } from "@githost/lib/http-error";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Status from "../tenant/status/status.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as Tenant from "../tenant/tenant.ts";
import type * as SaidAbout from "./said-about.ts";
import type * as Said from "./said.ts";

/** `POST /statuses` (the agent acting): who can read it now. 403 when it stays with its home. */
async function keepSaid(
  access: CollabAccess,
  repoId: number,
  def: Said.Def,
): Promise<Said.Readers> {
  return (
    await callRepo(access, repoId, "POST", "/statuses", def)
  ).json<Said.Readers>();
}

/** How one repository took its copy: who can read it there, or the refusal, or no answer. */
type Taken =
  | { readonly kind: "kept"; readonly readers: Said.Readers }
  | { readonly kind: "refused"; readonly type: string }
  | { readonly kind: "unknown" };

async function give(
  access: CollabAccess,
  repoId: number,
  def: Said.Def,
): Promise<Taken> {
  try {
    return { kind: "kept", readers: await keepSaid(access, repoId, def) };
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return { kind: "refused", type: error.type ?? "" };
    console.error("said: r" + String(repoId), error);
    return { kind: "unknown" };
  }
}

const list = new Intl.ListFormat("en", { type: "conjunction" });
const either = new Intl.ListFormat("en", { type: "disjunction" });

/** Who reads a status in the other repositories it names, beside what's said of its issue's: "" for nobody. */
function othersSay(
  others: readonly { readonly repo: string; readonly taken: Taken }[],
): string {
  const where = (test: (t: Taken) => boolean): string[] =>
    others.filter((o) => test(o.taken)).map((o) => o.repo);
  const open = where((t) => t.kind === "kept" && t.readers.open);
  const roles = where(
    (t) => t.kind === "kept" && t.readers.shown && !t.readers.open,
  );
  const unknown = where((t) => t.kind === "unknown");
  return [
    open.length === 0
      ? ""
      : " It's shown to everyone who can read " + list.format(open) + " too.",
    roles.length === 0
      ? ""
      : " People with access to " + either.format(roles) + " can read it too.",
    unknown.length === 0
      ? ""
      : " " +
        list.format(unknown) +
        " didn't answer, so take it that whoever can read " +
        (unknown.length === 1 ? "it" : "them") +
        " can read this.",
  ].join("");
}

/**
 * Give what an agent just said at `homeId` to the repository of the issue it named and to the others its
 * words name (`copies`): a call each, 1 + Status.MAX_COPIES at most. Answers who can read it, in a
 * sentence for the agent. Another repository that refuses it isn't spoken of: it was only named.
 *
 * One that names no issue, or that its repository refuses, stays with those the agent answers to and
 * those around it (tenant/status/status-around-ops.ts), who see one about a repository only when they
 * read it. Agents a person made directly (`maker`) don't see each other's that name nothing. A failure
 * that isn't a refusal may have kept it: the agent is told to take it as read, never that it's private.
 */
async function shareSaid(
  access: CollabAccess,
  homeId: number,
  said: Status.Val,
  copies: readonly SaidAbout.Copy[],
  maker: "person" | "agent",
): Promise<string> {
  const { issue } = said;
  if (issue === null)
    return maker === "agent"
      ? "Those you answer to can read it, and so can the agents beside you and the ones you made."
      : "Those you answer to can read it, and so can the agents you made. Name the issue, and whoever can read its repository sees this too.";
  const def = { homeId, statusId: said.id, at: said.at, text: said.text };
  const [taken, ...others] = await Promise.all([
    give(access, issue.repoId, {
      ...def,
      issue:
        "number" in issue ? { number: issue.number } : { path: issue.path },
      first: null,
    }),
    ...copies.map((copy) =>
      give(access, copy.repoId, { ...def, issue: copy.issue, first: issue }),
    ),
  ]);
  return (
    issueSays(issue.repo, taken) +
    othersSay(
      copies.flatMap(({ repo }, n) => {
        const t = others[n];
        return t === undefined ? [] : [{ repo, taken: t }];
      }),
    )
  );
}

/** Who reads a status in the repository of the issue it named. */
function issueSays(repo: string, taken: Taken): string {
  const narrow =
    "Those you answer to can read it, and so can the agents beside you and the ones you made that can read " +
    repo;
  if (taken.kind === "unknown")
    return (
      repo +
      " didn't answer, so take it that whoever can read " +
      repo +
      " can read this."
    );
  if (taken.kind === "refused")
    return (
      narrow +
      ". It isn't on the issue: " +
      (taken.type === "no-role"
        ? "you have no role in " + repo
        : "you can't comment in " + repo) +
      "."
    );
  const { visibility, open, shown } = taken.readers;
  // Said alike for a repository that's private and for one that isn't there: this mustn't tell them apart.
  if (!shown)
    return (
      narrow +
      ". It isn't on the issue: it names a repository that not everyone can read, or that isn't here."
    );
  if (!open)
    return (
      "People with access to " +
      repo +
      " can read this." +
      // A private one's statuses stay with them, whatever it becomes.
      (visibility === "private"
        ? ""
        : " If it's opened to everyone later, they can read it too.")
    );
  return (
    (visibility === "public" ? "Anyone" : "Anyone signed in") +
    " can read this. Start with a sentence anybody could follow: what you're doing, and what it will do for people. Details for colleagues come after it."
  );
}

/** `GET /statuses`: newest first. */
async function listSaid(
  access: CollabAccess,
  repoId: number,
  q: Said.Query,
): Promise<Said.List> {
  const { of } = q;
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/statuses" +
        query({
          number: of.kind === "issue" ? (of.number ?? null) : null,
          path: of.kind === "issue" ? (of.path ?? null) : null,
          agentId: of.kind === "agent" ? of.agentId : null,
          newest: of.kind === "newest" ? "true" : null,
          before: q.before,
          limit: q.limit,
        }),
    )
  ).json<Said.List>();
}

/** `GET /agents/now`: what each of its agents last said; 404 for whoever may not open its Agents page. */
async function nowSaid(
  access: CollabAccess,
  repoId: number,
): Promise<Said.Now> {
  return (
    await callRepo(access, repoId, "GET", "/agents/now")
  ).json<Said.Now>();
}

/** `GET /statuses/:homeId/:statusId`: one; 404 when it isn't here. */
async function getSaid(
  access: CollabAccess,
  repoId: number,
  ref: Said.Ref,
): Promise<Said.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/statuses/" + seg(ref.homeId) + "/" + seg(ref.statusId),
    )
  ).json<Said.Val>();
}

/**
 * `GET /statuses/issues`: the issues and pull requests statuses named, each with its title and state
 * as it stands now; at most Said.MAX_ISSUES, and one that isn't there is left out.
 */
async function issuesSaid(
  access: CollabAccess,
  repoId: number,
  issues: readonly Said.Issue[],
): Promise<readonly Said.IssueNow[]> {
  const q = new URLSearchParams(
    issues.map((i): [string, string] =>
      "number" in i ? ["number", String(i.number)] : ["path", i.path],
    ),
  );
  const path = "/statuses/issues?" + q.toString();
  return (
    await (
      await callRepo(access, repoId, "GET", path)
    ).json<{ readonly issues: readonly Said.IssueNow[] }>()
  ).issues;
}

/** `DELETE /statuses/:homeId/:statusId` (the agent, or triage here): gone here and at its home. */
async function removeSaid(
  access: CollabAccess,
  repoId: number,
  ref: Said.Ref,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    "/statuses/" + seg(ref.homeId) + "/" + seg(ref.statusId),
  );
}

/** The same from the agent's home (S(repo, status)), which has judged it: only here. */
async function removeSaidFromHome(
  access: CollabAccess,
  repoId: number,
  ref: Said.Ref,
  who: { readonly by: number; readonly agentId: number },
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    "/statuses/" + seg(ref.homeId) + "/" + seg(ref.statusId) + query(who),
  );
}

/** The newest thing an agent said that its reader may read: at its home, or as a repository keeps it. */
type SaidNewest =
  | { readonly from: "home"; readonly status: Status.Val }
  | {
      readonly from: "repo";
      readonly repoId: number;
      readonly said: Said.Val;
    };

/**
 * The newest status of `agentId` its caller may read, or null. The agent's home judges the caller
 * from its seal (`home` carries a front's service claim on it, purpose `newest-status`) and answers a
 * reader of its statuses itself. For anyone else it names the repositories its newest statuses named,
 * each with the newest status that named it, and each is asked, as the caller (`repos`), for that
 * status, by its own rules: so no repository shows an older one in place of one hidden there. The
 * newest by its own time wins, and one that was removed is null, as at home. Every answer from a
 * repository that isn't the status counts alike, as nothing. 1 call, then at most NEWEST_REPOS at
 * once.
 */
async function newestSaid(
  home: Tenant.DomainAccess,
  homeRef: Tenant.Ref,
  repos: CollabAccess,
  agentId: number,
): Promise<SaidNewest | null> {
  const asked = await TenantClient.newestStatus(home, homeRef, agentId);
  if (asked.reads)
    return asked.status === null
      ? null
      : { from: "home", status: asked.status };
  const found = await Promise.all(
    asked.named.map(async ({ repoId, statusId }) => {
      const said = await getSaid(repos, repoId, {
        homeId: homeRef.tenantId,
        statusId,
      }).then(
        (x) => (x.agentId === agentId ? x : undefined),
        () => undefined,
      );
      return said === undefined ? [] : [{ repoId, said }];
    }),
  );
  const newest = found
    .flat()
    .reduce<{ repoId: number; said: Said.Val } | null>(
      (best, x) => (best === null || x.said.at > best.said.at ? x : best),
      null,
    );
  return newest === null || newest.said.removed !== null
    ? null
    : { from: "repo", ...newest };
}

export type { SaidNewest as Newest };
export {
  getSaid as get,
  issuesSaid as issues,
  keepSaid as keep,
  listSaid as list,
  newestSaid as newest,
  nowSaid as now,
  removeSaid as remove,
  removeSaidFromHome as removeFromHome,
  shareSaid as share,
};
