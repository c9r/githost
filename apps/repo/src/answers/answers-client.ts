// The answers aspect's typed client (backend-client): one function per route in answers-routes.ts,
// each one call to `r<repoId>`.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Answers from "./answers.ts";

/** `POST /answers/tell`. */
async function tellOfAnswer(
  access: CollabAccess,
  repoId: number,
  tell: Answers.Tell,
): Promise<Answers.Told> {
  return (
    await callRepo(access, repoId, "POST", "/answers/tell", tell)
  ).json<Answers.Told>();
}

/** `POST /answers/reply`. */
async function replyToAnswer(
  access: CollabAccess,
  repoId: number,
  reply: Answers.Reply,
): Promise<Answers.ReplyVal> {
  return (
    await callRepo(access, repoId, "POST", "/answers/reply", reply)
  ).json<Answers.ReplyVal>();
}

/** `GET /answers/beliefs`: what was said here to each of `beliefs`, at most BELIEFS_MAX. */
async function answersAbout(
  access: CollabAccess,
  repoId: number,
  beliefs: readonly string[],
): Promise<readonly Answers.About[]> {
  const q = new URLSearchParams(beliefs.map((b) => ["belief", b]));
  return (
    await callRepo(access, repoId, "GET", "/answers/beliefs?" + String(q))
  ).json<readonly Answers.About[]>();
}

export { answersAbout as about, replyToAnswer as reply, tellOfAnswer as tell };
