// The secret-scanning aspect's handlers (secret-scanning-routes.ts). A placeholder is its pusher's alone: anyone
// else, and a repository with push protection off, is answered 404 before anything is said of it.
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import * as AuditActs from "../audit/audit-acts.ts";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as SecretScanning from "./secret-scanning.ts";
import {
  BYPASS_MS,
  REASONS,
  TOKEN_TYPE,
  TOKEN_TYPE_NAME,
} from "./secret-scanning.ts";
import { SECRET_SCANNING_ROUTES } from "./secret-scanning-routes.ts";
import * as SecretScanningSql from "./secret-scanning-sql.ts";

const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message:
      "Placeholder ID not found, or push protection is disabled on this repository.",
  });
};

/** The placeholder, when the caller is the pusher it's for and push protection is on; else 404. */
function placeholderFor(
  access: Repo.ContextAccess,
  placeholder: string,
): SecretScanning.Val {
  const { sql } = access.context;
  const repo = RepoSql.select(sql);
  const p = SecretScanningSql.selectPlaceholder(sql, placeholder);
  const me = subjectOf(access).accountId;
  if (
    repo === undefined ||
    !repo.settings.secretScanningPushProtection ||
    p === undefined ||
    me === null ||
    p.pusher !== me
  )
    return notFound();
  return p;
}

function reasonOf(v: unknown): SecretScanning.Reason {
  const found = REASONS.find((r) => r === v);
  if (found === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "reason must be one of " + REASONS.join(", "),
    });
  return found;
}

async function routeSecretScanning(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    SECRET_SCANNING_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql } = access.context;
  const now = Date.now();
  switch (route.method + " " + route.path) {
    case "POST /secret-scanning/push-protection-bypasses": {
      const body = Parse.record(await readBody(request));
      const placeholder = body["placeholder_id"];
      if (typeof placeholder !== "string" || placeholder === "")
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "placeholder_id is required",
        });
      const reason = reasonOf(body["reason"]);
      const p = placeholderFor(access, placeholder);
      const expireAt = now + BYPASS_MS;
      const repo = RepoSql.select(sql);
      AuditActs.byCaller(access, { now }, () => {
        SecretScanningSql.takeBypass(sql, p.placeholder, reason, now, expireAt);
        if (repo !== undefined)
          AuditSql.entry(sql, {
            what: "push-protection-bypass",
            who: null,
            on: { kind: "repository", id: repo.repoId },
            before: null,
            after: {
              placeholder: p.placeholder,
              reason,
              commit: p.commit,
              expireAt,
            },
          });
      });
      const taken: SecretScanning.Taken = {
        reason,
        expire_at: new Date(expireAt).toISOString(),
        token_type: TOKEN_TYPE,
      };
      return json(taken);
    }
    case "GET /secret-scanning/unblock-secret/:placeholder": {
      const p = placeholderFor(access, params["placeholder"] ?? "");
      return json({
        placeholder_id: p.placeholder,
        token_type: TOKEN_TYPE,
        token_type_display_name: TOKEN_TYPE_NAME,
        commit: p.commit,
        path: p.path,
        line: p.line,
        reason: p.reason,
        expire_at:
          p.expireAt === null || p.expireAt <= now
            ? null
            : new Date(p.expireAt).toISOString(),
      });
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { routeSecretScanning };
