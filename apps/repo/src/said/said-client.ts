// The said aspect's typed client (backend-client): one function per route in said-routes.ts, each one
// call to `r<repoId>`, on issues-client.ts's callRepo.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { HttpError } from "@githost/lib/http-error";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Status from "../tenant/status/status.ts";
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

/**
 * Give what an agent just said at `homeId` to the repository it named (1 call), and say who can read
 * it, in a sentence for the agent. One that names nothing, or that the repository refuses, stays with
 * those the agent answers to and those around it (tenant/status/status-around-ops.ts), who see one
 * about a repository only when they read it. Agents a person made directly (`maker`) don't see each
 * other's that name nothing. A failure that isn't a refusal may have kept it: the agent is told to
 * take it as read, never that it's private.
 */
async function shareSaid(
  access: CollabAccess,
  homeId: number,
  said: Status.Val,
  maker: "person" | "agent",
): Promise<string> {
  const { issue } = said;
  if (issue === null)
    return maker === "agent"
      ? "Those you answer to can read it, and so can the agents beside you and the ones you made."
      : "Those you answer to can read it, and so can the agents you made. Name the issue, and whoever can read its repository sees this too.";
  const narrow =
    "Those you answer to can read it, and so can the agents beside you and the ones you made that can read " +
    issue.repo;
  try {
    const { visibility, open, shown } = await keepSaid(access, issue.repoId, {
      homeId,
      statusId: said.id,
      at: said.at,
      text: said.text,
      issue:
        "number" in issue ? { number: issue.number } : { path: issue.path },
    });
    // Said alike for a repository that's private and for one that isn't there: this mustn't tell them apart.
    if (!shown)
      return (
        narrow +
        ". It isn't on the issue: it names a repository that not everyone can read, or that isn't here."
      );
    if (!open)
      return (
        "People with access to " +
        issue.repo +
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
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) {
      console.error("said: r" + String(issue.repoId), error);
      return (
        issue.repo +
        " didn't answer, so take it that whoever can read " +
        issue.repo +
        " can read this."
      );
    }
    return (
      narrow +
      ". It isn't on the issue: " +
      (error.type === "no-role"
        ? "you have no role in " + issue.repo
        : "you can't comment in " + issue.repo) +
      "."
    );
  }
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

export {
  getSaid as get,
  issuesSaid as issues,
  keepSaid as keep,
  listSaid as list,
  nowSaid as now,
  removeSaid as remove,
  removeSaidFromHome as removeFromHome,
  shareSaid as share,
};
