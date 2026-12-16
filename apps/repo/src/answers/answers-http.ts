// The answers aspect's HTTP surface: can() once at the edge, the lookups a write needs, then
// AnswersOps in one transaction. Bodies are parsed here.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  json,
  mustReach,
  openedOf,
  reachesHere,
  readBody,
} from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { actingOf } from "../repo/acting.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Answers from "./answers.ts";
import * as AnswersOps from "./answers-ops.ts";
import * as AnswersSql from "./answers-sql.ts";
import { ANSWERS_ROUTES } from "./answers-routes.ts";

/** A text someone must write: trimmed, 1 to `max` characters. */
function words(v: unknown, field: string, max: number): string {
  const s = Parse.str(v, field).trim();
  if (s === "" || s.length > max)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: field + " is 1 to " + String(max) + " characters",
    });
  return s;
}

/** Another repository's `owner/name`, or null for this one. */
function elsewhereRepo(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = Parse.str(v, "repo");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/.test(s))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "repo is owner/name",
    });
  return s;
}

function parseTell(body: unknown): Answers.Tell {
  const b = Parse.record(body);
  const { number, accountId } = b;
  return {
    path: Parse.str(b.path, "path"),
    number:
      number === undefined || number === null
        ? null
        : Parse.id(number, "number"),
    repo: elsewhereRepo(b.repo),
    accountId:
      accountId === undefined || accountId === null
        ? null
        : Parse.id(accountId, "accountId"),
    elsewhere: b.elsewhere === true,
    why: words(b.why, "why", Answers.WHY_MAX),
  };
}

/**
 * @route POST /answers/tell
 */
async function postTell(
  access: Repo.ContextAccess,
  request: Request,
  now: number,
): Promise<Response> {
  const answer = await can(access, "issues:write");
  const input = parseTell(await readBody(request));
  const { context } = access;
  const { entity, ports, sql } = context;
  const accountId = AnswersOps.targetOf(sql, input);
  const { answer: given } = context.storage.transactionSync(() =>
    AnswersOps.mustBeDecided(sql, input),
  );
  const gone = (await ports.directory.ended([accountId])).has(accountId);
  // Work here is someone's who reads here, or it's refused as before. Work in another repository may
  // be someone's who can't: they're told there, by the caller's comment, and sent nothing from here.
  const readsHere = gone || (await reachesHere(access, accountId));
  if (!readsHere && input.repo === null)
    await mustReach(access, "accountId", [accountId], "people");
  const logins = await ports.directory.logins([
    entity.ownerId,
    ...(given.byId === null ? [] : [given.byId]),
  ]);
  return json(
    AnswersOps.tell(
      access,
      actingOf(access, answer),
      input,
      {
        gone,
        readsHere,
        names: {
          by: given.byId === null ? undefined : logins.get(given.byId),
          repository: (logins.get(entity.ownerId) ?? "") + "/" + entity.name,
          origin: context.env.PUBLIC_ORIGIN,
        },
      },
      now,
    ),
  );
}

/**
 * @route GET /answers/beliefs
 */
async function getBeliefs(
  access: Repo.ContextAccess,
  url: URL,
): Promise<Response> {
  await can(access, "contents:read");
  const beliefs = url.searchParams.getAll("belief");
  if (beliefs.length > Answers.BELIEFS_MAX)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "at most " + String(Answers.BELIEFS_MAX) + " beliefs",
    });
  return json(
    AnswersSql.selectAbout(
      access.context.sql,
      beliefs.map((b) => b.toLowerCase()),
    ),
  );
}

/**
 * @route POST /answers/reply
 */
async function postReply(
  access: Repo.ContextAccess,
  request: Request,
  now: number,
): Promise<Response> {
  const answer = await can(access, "issues:write");
  const b = Parse.record(await readBody(request));
  return json(
    AnswersOps.reply(
      access,
      actingOf(access, answer),
      {
        path: Parse.str(b.path, "path"),
        text: words(b.text, "text", Answers.REPLY_MAX),
        question:
          b.question === undefined || b.question === null
            ? null
            : words(b.question, "question", Answers.QUESTION_MAX),
      },
      now,
    ),
    201,
  );
}

/**
 * @route /answers
 */
async function routeAnswers(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(ANSWERS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  switch (route.path) {
    case "/answers/beliefs":
      return getBeliefs(access, url);
    case "/answers/tell":
      return postTell(access, request, now);
    case "/answers/reply":
      return postReply(access, request, now);
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "no such route",
      });
  }
}

export { routeAnswers };
