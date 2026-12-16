// "Tell someone else", on a decision's page: a person passes an answer on to work it may reach, as
// the agent that asked or assumed does with `tell_about_decision`, and in the same way. The work is
// named as @githost/lib/pass-on reads it; work in another repository is found only if the viewer reads
// that repository, and is read as them, so nothing they can't see can be named or confirmed to exist.
//
// Bounds, in subrequests: work here, 1 (the tell, which comments there itself); an account, 2 (the
// directory, the tell); work in another repository, 4 (which repositories the viewer reads, the work,
// the tell, the comment there), and 5 when its author can't read the decision's repository (their
// name, for the comment that tells them).
import { HttpError } from "@githost/lib/http-error";
import { passedOnComment, type Named } from "@githost/lib/pass-on";
import * as AnswersClient from "@githost/repo/answers-client";
import type * as Answers from "@githost/repo/answers";
import * as IssuesClient from "@githost/repo/issues-client";
import type { Services } from "../services/request";
import { accountIds, onRepo, people, readableNames } from "./collab";

/** What became of it: told, already told, or nobody there; and whether the comment elsewhere was left. */
export interface Passed {
  readonly how: Answers.ToldHow;
  /** Where the work is, when it isn't the decision's repository. */
  readonly repo: string | null;
  /** False when work in another repository couldn't be commented on; null when there was none to leave. */
  readonly commented: boolean | null;
  /** False: its author can't read the decision's repository, so the comment there is all that told them. */
  readonly readsHere: boolean;
}

/**
 * Pass the answer in the decision file `path` of repository `here` on to `named`, with the viewer's
 * sentence `why`. `page` is the decision's page, linked from a comment elsewhere only when the
 * decision's repository is public. Refusals are HttpErrors, said on the page.
 */
export async function passOn(
  s: Services,
  here: { readonly repoId: number },
  path: string,
  named: Named,
  why: string,
  page: string,
): Promise<Passed> {
  if (named.kind === "account") {
    const ids = await accountIds(s, [named.login]);
    const accountId = ids.get(named.login.toLowerCase());
    if (accountId === undefined)
      throw new HttpError({
        status: 404,
        message: `There's nobody called ${named.login} here.`,
      });
    const done = await onRepo(s, "repo answers tell", (a) =>
      AnswersClient.tell(a, here.repoId, {
        path,
        number: null,
        repo: null,
        accountId,
        elsewhere: false,
        why,
      }),
    );
    return { how: done.how, repo: null, commented: null, readsHere: true };
  }
  if (named.repo === null) {
    const done = await onRepo(s, "repo answers tell", (a) =>
      AnswersClient.tell(a, here.repoId, {
        path,
        number: named.number,
        repo: null,
        accountId: null,
        elsewhere: false,
        why,
      }),
    );
    return { how: done.how, repo: null, commented: null, readsHere: true };
  }
  // Another repository: one the viewer can't read reads exactly as one that isn't there.
  const reads = await readableNames(s, [], [named.repo]);
  const [found] = [...reads];
  if (found === undefined)
    throw new HttpError({
      status: 404,
      message: `${named.repo} isn't there, or you can't read it.`,
    });
  const [repoId, repo] = found;
  const work = await onRepo(s, "repo issue", (a) =>
    IssuesClient.get(a, repoId, named.number),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404)
      throw new HttpError({
        status: 404,
        message: `${repo} has no pull request or issue #${named.number}.`,
      });
    throw e;
  });
  const done = await onRepo(s, "repo answers tell", (a) =>
    AnswersClient.tell(a, here.repoId, {
      path,
      number: named.number,
      repo,
      accountId: work.author.accountId,
      elsewhere: false,
      why,
    }),
  );
  if (done.how === "already")
    return { how: done.how, repo, commented: null, readsHere: done.readsHere };
  // Its author can't read the answer's repository: nothing was sent from there, so this comment,
  // naming them, is what tells them, in the viewer's sentence alone.
  const to = done.readsHere
    ? undefined
    : (await people(s, [work.author.accountId]))(work.author.accountId).login;
  const commented = await onRepo(s, "repo comment", (a) =>
    IssuesClient.commentOn(a, repoId, named.number, {
      body: passedOnComment(done.open ? page : null, why, to),
      mentions: to === undefined ? [] : [work.author.accountId],
    }),
  ).then(
    () => true,
    // Its author has been told by now: say the comment couldn't be left rather than fail.
    () => false,
  );
  return { how: done.how, repo, commented, readsHere: done.readsHere };
}
