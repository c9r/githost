// The decisions aspect's HTTP surface: can() once at the edge, then DecisionsOps in one
// transaction. Bodies and queries are parsed here; a body this deploy can't read is a 400.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, mustReach, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import * as NotifyTeams from "../notify/notify-teams.ts";
import { actingOf, readerOf } from "../repo/acting.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Decisions from "./decisions.ts";
import * as DecisionsOps from "./decisions-ops.ts";
import { DECISIONS_ROUTES } from "./decisions-routes.ts";

const KINDS: readonly Decisions.Kind[] = [
  "review",
  "merge",
  "run_approval",
  "ask",
];
const ACTS: readonly Decisions.Act[] = [
  "approve",
  "feedback",
  "delegate",
  "take_back",
];

function parseAsk(body: unknown): Decisions.Ask {
  const b = Parse.record(body);
  return {
    kind: Parse.oneOf(["ask", "merge"] as const, b["kind"], "kind"),
    subject: Parse.id(b["subject"], "subject"),
    askedOf: Parse.id(b["askedOf"], "askedOf"),
    question: Parse.nullableStr(b["question"], "question") ?? null,
  };
}

function parseAct(body: unknown): Decisions.ActInput {
  const b = Parse.record(body);
  const to = b["to"];
  return {
    action: Parse.oneOf(ACTS, b["action"], "action"),
    to:
      to === undefined || to === null
        ? undefined
        : to === "asker"
          ? "asker"
          : Parse.id(to, "to"),
    note: Parse.nullableStr(b["note"], "note"),
    mentions: Parse.mentionIds(b["mentions"], "mentions") ?? [],
    mentionedTeams: Parse.teamSlugs(b),
  };
}

/** GET /decisions's query; `me` is the caller's own account. */
/**
 * Whom a decision is asked of or handed to is no revoked or retired account, as main refused it:
 * a revoked agent's Inbox would hold a decision it can never answer. The directory 1.
 */
async function mustBeLive(
  access: Repo.ContextAccess,
  field: string,
  id: Repo.AccountId,
): Promise<void> {
  const ended = await access.context.ports.directory.ended([id]);
  if (ended.has(id))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${field}: account ${String(id)} is revoked or retired`,
    });
}

function parseList(url: URL, me: Repo.AccountId | null): Decisions.List {
  const q = url.searchParams;
  const param = (name: string): string | undefined => {
    const v = q.get(name);
    return v === null || v === "" ? undefined : v;
  };
  const forParam = param("for");
  const holder =
    forParam === undefined
      ? undefined
      : forParam === "me"
        ? (me ?? Parse.contract("for=me needs a signed-in caller"))
        : Parse.id(Number(forParam), "for");
  const subject = param("subject");
  return {
    state:
      Parse.queryOneOf(url, "state", ["open", "closed", "all"] as const) ??
      "open",
    holder,
    kind: Parse.queryOneOf(url, "kind", KINDS),
    subject:
      subject === undefined ? undefined : Parse.id(Number(subject), "subject"),
    page: Math.max(1, Parse.queryInt(url, "page") ?? 1),
    perPage: Math.min(
      Decisions.PAGE_MAX,
      Math.max(1, Parse.queryInt(url, "per_page") ?? 30),
    ),
  };
}

async function routeDecisions(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    DECISIONS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const id = (): number => Parse.numberParam(params, "id");
  switch (route.method + " " + route.path) {
    case "GET /decisions": {
      const answer = await can(access, "issues:read");
      const reader = readerOf(access, answer);
      return json(
        DecisionsOps.list(
          access,
          parseList(url, reader?.actor.accountId ?? null),
          reader,
        ),
      );
    }
    case "POST /decisions": {
      const answer = await can(access, "issues:write");
      const ask = parseAsk(await readBody(request));
      // Whom it asks reads this repository and is no organization (main's principal check).
      await mustReach(access, "askedOf", [ask.askedOf], "people");
      await mustBeLive(access, "askedOf", ask.askedOf);
      return json(
        DecisionsOps.ask(access, actingOf(access, answer), ask, now),
        201,
      );
    }
    case "GET /decisions/:id(\\d+)": {
      const answer = await can(access, "issues:read");
      return json(DecisionsOps.read(access, id(), readerOf(access, answer)));
    }
    case "POST /decisions/:id(\\d+)": {
      const input = parseAct(await readBody(request));
      const asks = DecisionsOps.permissionOf(access, id(), input.action);
      const answer = await can(
        access,
        asks.action,
        asks.ref === undefined ? {} : { ref: asks.ref },
      );
      // Handed on to an account: as an ask, someone who reads this repository, no organization.
      if (input.action === "delegate" && typeof input.to === "number") {
        await mustReach(access, "to", [input.to], "people");
        await mustBeLive(access, "to", input.to);
      }
      const acting = actingOf(access, answer);
      const teamMentions = DecisionsOps.reviews(access, id(), input.action)
        ? await NotifyTeams.expand(
            access.context,
            input.mentionedTeams ?? [],
            acting.actor.accountId,
          )
        : NotifyTeams.NONE;
      return json(
        DecisionsOps.act(access, acting, id(), input, now, teamMentions),
      );
    }
    case "GET /decisions/:id(\\d+)/versions": {
      const answer = await can(access, "issues:read");
      const before = Parse.queryInt(url, "before");
      return json(
        DecisionsOps.versions(access, actingOf(access, answer), id(), {
          before,
          limit: Parse.queryLimit(url, 30),
        }),
      );
    }
    case "POST /decisions/:id(\\d+)/versions/restore": {
      const answer = await can(access, "issues:write");
      const b = Parse.record(await readBody(request));
      return json(
        DecisionsOps.restore(
          access,
          actingOf(access, answer),
          id(),
          Parse.id(b["version"], "version"),
          now,
        ),
      );
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " isn't served yet",
      });
  }
}

export { routeDecisions, parseAsk, parseAct, parseList };
