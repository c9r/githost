// The codespaces aspect's HTTP, inside the keys object of a level (KeysDomain.codespaces): the scope check,
// each body read with care, and one operation a route (codespaces-ops.ts).
import type { OpenedClaims as ClaimsOpened } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Matched } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as Codespaces from "./codespaces.ts";
import * as CodespacesExport from "./codespaces-export.ts";
import * as CodespacesOps from "./codespaces-ops.ts";
import * as CodespacesSql from "./codespaces-sql.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const noContent = (): Response => new Response(null, { status: 204 });

const refused = (): never => {
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: "This claim isn't for these secrets",
  });
};
const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** auth's purpose for a person's own account (a User), whose secrets are always "selected", as on GitHub. */
const USER = "codespaces-user";

/**
 * Who may reach a level at all: a repository's object only on Repo's claim (Repo decided for its own
 * repository, whose object this is by name), an account's only on auth's claim for this very account. A
 * start's read is api's, for either. Checked after the route's own `accepts`, which names the purposes.
 */
function requireScope(
  scope: Codespaces.Scope,
  opened: ClaimsOpened | undefined,
): void {
  const c = opened?.claims;
  if (c?.kind !== "service") return refused();
  if (c.purpose === "codespaces-start") {
    if (opened?.iss !== "api") refused();
    // An organization's Actions secrets go to a job, never to a machine's start.
    if (scope.kind === "account" && scope.actions === true) refused();
    return;
  }
  // A job's read of its organization's Actions secrets: the repository's own CI (CiSecretsOps.secretsFor).
  if (c.purpose === "actions-job") {
    if (
      opened?.iss !== "repo" ||
      scope.kind !== "account" ||
      scope.actions !== true
    )
      refused();
    return;
  }
  // A repository's export and restore: Repo's, at a repository's level only. No account's secrets are in a backup.
  if (c.purpose === "keys-export" || c.purpose === "keys-restore") {
    if (opened?.iss !== "repo" || scope.kind !== "repository") refused();
    return;
  }
  // Claude's paths (codespaces-claude-http.ts), at an account's level only: api's, and auth's for that account.
  if (c.purpose === "codespaces-claude") {
    if (scope.kind !== "account") return refused();
    const auths =
      opened?.iss === "auth" &&
      c.acting.kind === "for" &&
      c.acting.id === scope.accountId;
    if (opened?.iss !== "api" && !auths) refused();
    return;
  }
  if (c.purpose !== "codespaces" && c.purpose !== USER) return refused();
  if (scope.kind === "repository") {
    if (c.purpose === USER) refused();
    if (opened?.iss !== "repo") refused();
    return;
  }
  if (
    opened?.iss !== "auth" ||
    c.acting.kind !== "for" ||
    c.acting.id !== scope.accountId
  )
    refused();
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function idsOf(raw: unknown, what: string, of = "repository"): number[] {
  if (!Array.isArray(raw) || !raw.every(isId))
    return invalid(what + " must be " + of + " ids");
  return raw;
}

function namesOf(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === "string"))
    return invalid("names must be secrets' names");
  return raw;
}

function valueIn(raw: unknown): Codespaces.ValueIn | undefined {
  if (raw === undefined) return undefined;
  if (isRecord(raw) && typeof raw["value"] === "string")
    return { value: raw["value"] };
  if (
    isRecord(raw) &&
    typeof raw["encrypted"] === "string" &&
    typeof raw["keyId"] === "string"
  )
    return { encrypted: raw["encrypted"], keyId: raw["keyId"] };
  return invalid("value must be {value} or {encrypted, keyId}");
}

const VISIBILITIES: readonly Codespaces.Visibility[] = [
  "all",
  "private",
  "selected",
];

function putOf(body: Record<string, unknown>): Codespaces.PutBody {
  const by = body["by"];
  if (!isId(by)) return invalid("by is required: who sets it");
  const visibility = body["visibility"];
  if (
    visibility !== undefined &&
    !VISIBILITIES.includes(visibility as Codespaces.Visibility)
  )
    invalid("visibility must be all, private or selected");
  const value = valueIn(body["value"]);
  const place = CodespacesOps.placeIn(body["place"]);
  const raw = body["agents"];
  if (raw !== undefined && raw !== "all" && raw !== "selected")
    invalid("agents must be all or selected");
  const agents = raw as Codespaces.Agents | undefined;
  return {
    by,
    ...(agents === undefined ? {} : { agents }),
    ...(body["selectedAgents"] === undefined
      ? {}
      : {
          selectedAgents: idsOf(
            body["selectedAgents"],
            "selectedAgents",
            "agent",
          ),
        }),
    ...(value === undefined ? {} : { value }),
    ...(visibility === undefined
      ? {}
      : { visibility: visibility as Codespaces.Visibility }),
    ...(body["selected"] === undefined
      ? {}
      : { selected: idsOf(body["selected"], "selected") }),
    ...(place === undefined ? {} : { place }),
  };
}

function pageOf(url: URL): { limit: number; offset: number } {
  const limit = Number(url.searchParams.get("limit") ?? "30");
  const offset = Number(url.searchParams.get("offset") ?? "0");
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    invalid("limit is 1 to 100, and offset at least 0");
  return { limit, offset };
}

function startOf(body: Record<string, unknown>): Codespaces.StartQuery {
  const repoId = body["repoId"];
  if (repoId !== null && !isId(repoId))
    invalid("repoId is a repository's id, or null");
  if (typeof body["private"] !== "boolean") invalid("private is true or false");
  const agentId = body["agentId"];
  if (agentId !== undefined && agentId !== null && !isId(agentId))
    invalid("agentId is an agent's id, or null");
  return {
    repoId: repoId as number | null,
    private: body["private"] === true,
    agentId: (agentId as number | null | undefined) ?? null,
  };
}

function useOf(body: Record<string, unknown>): Codespaces.UseQuery {
  const name = body["name"];
  if (typeof name !== "string") invalid("name is the secret's name");
  return { ...startOf(body), name: name as string };
}

/** A box as sealed-box.ts makes one: `b1.<kid>.<epk>.<iv>.<ciphertext>`. Never repeated in a refusal. */
const BOX =
  /^b1\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** A repository's level, as scopeName writes it. */
const REPOSITORY = /^r[1-9]\d{0,15}$/;
/** The largest value's box: MAX_SECRET_BYTES in base64url, and what seals it. */
const MAX_BOX = 70_000;

const timeOf = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : invalid(what + ": a time in ms");

/** A row of a restore's page, read with care: it came from a file anyone may have edited. */
function exportedOf(
  row: unknown,
  at: string,
): Codespaces.ExportedSecret<number> {
  if (!isRecord(row)) return invalid(at + " must be an object");
  const { name, box, version, shape, updatedBy, sealedAs } = row;
  if (typeof name !== "string") return invalid(at + ".name: a secret's name");
  if (typeof box !== "string" || box.length > MAX_BOX || !BOX.test(box))
    return invalid(at + ".box: a sealed box");
  if (!isId(version)) return invalid(at + ".version: a count from 1");
  if (updatedBy !== 0 && !isId(updatedBy))
    return invalid(at + ".updatedBy: an account's id, or 0");
  if (
    sealedAs !== null &&
    (typeof sealedAs !== "string" || !REPOSITORY.test(sealedAs))
  )
    return invalid(at + ".sealedAs: the repository it was set in, or null");
  return {
    name: CodespacesOps.nameOf(name),
    box,
    version,
    place: CodespacesOps.placeIn(row["place"]) ?? null,
    shape:
      shape === null || shape === undefined
        ? null
        : CodespacesSql.shapeOf(JSON.stringify(shape)),
    createdAt: timeOf(row["createdAt"], at + ".createdAt"),
    updatedAt: timeOf(row["updatedAt"], at + ".updatedAt"),
    updatedBy,
    sealedAs,
  };
}

function restoreOf(
  body: Record<string, unknown>,
): Codespaces.RestoreSecretsBody {
  const { source, secrets } = body;
  if (!isId(source)) return invalid("source: the exported repository's id");
  if (!Array.isArray(secrets) || secrets.length > Codespaces.EXPORT_PAGE)
    return invalid(
      "secrets must be a list of at most " + String(Codespaces.EXPORT_PAGE),
    );
  return {
    source,
    secrets: secrets.map((row: unknown, i) =>
      exportedOf(row, "secrets[" + String(i) + "]"),
    ),
  };
}

async function answer(
  context: CodespacesOps.Context,
  request: Request,
  url: URL,
  { route, params }: Matched,
  opened: ClaimsOpened | undefined,
): Promise<Response> {
  // A start's reads (its secrets, and the key door's per-use ask) answer nothing else, and nothing else
  // answers them.
  const isStart =
    route.path === "/codespaces/start" || route.path === "/codespaces/use";
  if (
    (opened?.claims.kind === "service" &&
      (opened.claims.purpose === "codespaces-start" ||
        opened.claims.purpose === "actions-job")) !== isStart
  )
    refused();
  const name = params["name"] ?? "";
  const repoId = Number(params["repoId"]);
  const agentId = Number(params["agentId"]);
  // auth's claim for a person's own account: the one level where a secret says which agents use it.
  const personal =
    opened?.claims.kind === "service" && opened.claims.purpose === USER;
  switch (route.method + " " + route.path.replace(/\(.*?\)/g, "")) {
    case "GET /codespaces/public-key":
      return json(await CodespacesOps.publicKey(context));
    case "GET /codespaces/secrets": {
      const { limit, offset } = pageOf(url);
      return json(CodespacesOps.listSecrets(context, limit, offset));
    }
    case "POST /codespaces/start":
      return json(
        CodespacesOps.forStart(context, startOf(await readObject(request))),
      );
    case "GET /codespaces/export":
      return json(
        CodespacesExport.exportSecrets(
          context,
          url.searchParams.get("after") ?? "",
        ),
      );
    case "POST /codespaces/restore":
      return json(
        CodespacesExport.restoreSecrets(
          context,
          restoreOf(await readObject(request)),
        ),
      );
    case "POST /codespaces/use":
      return json(
        CodespacesOps.useFor(context, useOf(await readObject(request))),
      );
    case "GET /codespaces/agents/:agentId":
      return json(CodespacesOps.forAgent(context, agentId));
    case "POST /codespaces/agents/:agentId/select": {
      const body = await readObject(request);
      CodespacesOps.selectAgent(
        context,
        personal,
        agentId,
        namesOf(body["names"]),
      );
      return noContent();
    }
    case "GET /codespaces/secrets/:name/agents": {
      const { limit, offset } = pageOf(url);
      return json(
        CodespacesOps.listSelectedAgents(
          context,
          name,
          personal,
          limit,
          offset,
        ),
      );
    }
    case "PUT /codespaces/secrets/:name/agents": {
      const body = await readObject(request);
      CodespacesOps.setSelectedAgents(
        context,
        name,
        personal,
        idsOf(body["agentIds"], "agentIds", "agent"),
      );
      return noContent();
    }
    case "PUT /codespaces/secrets/:name/agents/:agentId":
      CodespacesOps.addSelectedAgent(context, name, personal, agentId);
      return noContent();
    case "DELETE /codespaces/secrets/:name/agents/:agentId":
      CodespacesOps.removeSelectedAgent(context, name, personal, agentId);
      return noContent();
    case "GET /codespaces/secrets/:name":
      return json(CodespacesOps.getSecret(context, name));
    case "PUT /codespaces/secrets/:name": {
      const put = putOf(await readObject(request));
      // A person's own secret goes only where they select it, whoever calls (api's REST, the web pages):
      // with none selected, no machine has it.
      const isUser = personal;
      if (
        isUser &&
        put.visibility !== undefined &&
        put.visibility !== "selected"
      )
        invalid("A user's secret is always selected: name the repositories");
      const done = await CodespacesOps.putSecret(
        context,
        name,
        isUser ? { ...put, visibility: "selected" } : put,
        Date.now(),
        isUser,
      );
      return json(done, done.created ? 201 : 200);
    }
    case "DELETE /codespaces/secrets/:name":
      CodespacesOps.deleteSecret(context, name);
      return noContent();
    case "GET /codespaces/secrets/:name/repositories": {
      const { limit, offset } = pageOf(url);
      return json(CodespacesOps.listSelected(context, name, limit, offset));
    }
    case "PUT /codespaces/secrets/:name/repositories": {
      const body = await readObject(request);
      CodespacesOps.setSelected(
        context,
        name,
        idsOf(body["repoIds"], "repoIds"),
      );
      return noContent();
    }
    case "PUT /codespaces/secrets/:name/repositories/:repoId":
      CodespacesOps.addSelected(context, name, repoId);
      return noContent();
    case "DELETE /codespaces/secrets/:name/repositories/:repoId":
      CodespacesOps.removeSelected(context, name, repoId);
      return noContent();
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { answer, requireScope };
