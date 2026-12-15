// Point-in-time recovery of one repository's or account's Durable Object (the gateway's
// `POST /api/admin/pitr`; docs/selfhost/backup.md, "On a bad day"; program tests/parity/engine.ts
// E-21..E-25):
//
//   POST /api/admin/pitr {object: "repo" | "account", name, at | bookmark}
//     → 200 {object, name, bookmark, undo}
//
// A repository is `owner/name`; an account is a person's or organization's login, or an agent's
// `owner/name`. `at` is an ISO 8601 time in the last 30 days; `bookmark` a bookmark, such as an
// earlier recovery's `undo`, which recovers to just before it. The directory is D1, which recovers
// with D1's own Time Travel (`wrangler d1 time-travel restore`), outside the host; a Tenant isn't
// recovered here (its rows are rebuilt from the repositories' and accounts' facts).
//
// Checked as main checked: the caller (a site administrator: 401, 403), the object (400), the
// moment (400), the name (400), then the name on the directory's primary (404 where main would
// have recovered an object nobody names). The object's `POST /pitr` refusing the moment (local
// development keeps no history; Cloudflare, nothing past 30 days) is 422 with its reason. Then
// `POST /pitr/restart` ends the object's session, a call that always fails.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the directory's primary (1), the
// object's /pitr and /pitr/restart (2).
import { pitrAccount, restartAccount } from "@githost/auth/account-client";
import { primary, reads } from "@githost/directory/d1";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  repoByNameQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { PitrAnswer, PitrTarget } from "@githost/lib/pitr";
import * as RepoClient from "@githost/repo/repo-client";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The longest names taken (main's): a repository's `owner/name`, an account's login. */
const MAX_REPO_NAME = 200;
const MAX_ACCOUNT_NAME = 100;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface PitrAsk {
  readonly object: "repo" | "account";
  readonly name: string;
  readonly to: PitrTarget;
}

/** The body, checked in main's order: object, moment, name. 400 for anything else. */
async function readAsk(request: Request): Promise<PitrAsk> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const object = v["object"];
  if (object === "registry")
    return badRequest(
      "the directory is D1 now: recover it with wrangler d1 time-travel restore",
    );
  if (object !== "repo" && object !== "account")
    return badRequest("object must be repo or account");
  const bookmark = v["bookmark"];
  const at = v["at"];
  const to: PitrTarget =
    typeof bookmark === "string" && bookmark !== ""
      ? { bookmark }
      : typeof at === "string" && !Number.isNaN(Date.parse(at))
        ? { at: Date.parse(at) }
        : badRequest(
            "give at (an ISO 8601 time in the last 30 days) or bookmark",
          );
  const name = v["name"];
  const max = object === "repo" ? MAX_REPO_NAME : MAX_ACCOUNT_NAME;
  if (typeof name !== "string" || name.length > max)
    return badRequest("name must be a string");
  if (object === "repo" && ownerAndName(name) === undefined)
    return badRequest("name must be owner/name");
  return { object, name, to };
}

/** `owner/name`, or undefined when it isn't one. */
function ownerAndName(
  full: string,
): { readonly owner: string; readonly name: string } | undefined {
  const slash = full.indexOf("/");
  if (
    slash <= 0 ||
    slash !== full.lastIndexOf("/") ||
    slash === full.length - 1
  )
    return undefined;
  return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
}

const noSuch = (object: string): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such " + (object === "repo" ? "repository" : "account"),
  });
};

/**
 * @route POST /api/admin/pitr
 */
async function postPitr(call: AdminCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const ask = await readAsk(call.request);
  const { env } = call;
  const directory = reads(env.directory);
  const pair = ownerAndName(ask.name);
  const [repos, accounts, agents] = await primary(directory, [
    repoByNameQuery(
      ask.object === "repo" ? (pair?.owner ?? "") : "",
      ask.object === "repo" ? (pair?.name ?? "") : "",
    ),
    accountsByLoginsQuery(
      ask.object === "account" && pair === undefined ? [ask.name] : [],
    ),
    agentsByLoginsQuery(
      ask.object === "account" && pair !== undefined ? [ask.name] : [],
    ),
  ] as const);

  const claim = async (callee: "repo" | "auth"): Promise<string> =>
    await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee,
        purpose: "admin",
        acting: { kind: "for", id: caller.principal.id },
        rid: req.rid,
      },
      req.now,
    );

  let done: PitrAnswer;
  let name: string;
  if (ask.object === "repo") {
    const repo = repos[0] ?? noSuch("repo");
    name = repo.owner + "/" + repo.name;
    const access = { RepoDomain: env.RepoDomain, token: await claim("repo") };
    done = await RepoClient.pitr(access, repo.id, ask.to);
    await RepoClient.restart(access, repo.id).catch(() => {});
  } else {
    const person = accounts[0];
    const agent = agents[0];
    const account =
      person !== undefined
        ? { id: person.id, login: person.login }
        : agent !== undefined
          ? { id: agent.id, login: agent.owner + "/" + agent.name }
          : noSuch("account");
    name = account.login;
    const access = {
      AccountDomain: env.AccountDomain,
      token: await claim("auth"),
    };
    const ref = { accountId: account.id };
    done = await pitrAccount(access, ref, ask.to);
    await restartAccount(access, ref).catch(() => {});
  }
  return Response.json({
    object: ask.object,
    name,
    bookmark: done.bookmark,
    undo: done.undo,
  });
}

export { postPitr };
