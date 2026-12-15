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

export { replyToAnswer as reply, tellOfAnswer as tell };
