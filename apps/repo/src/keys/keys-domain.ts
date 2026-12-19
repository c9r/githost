// The keys Domain's Durable Object (backend-domain): one repository's keys, `r<repoId>`.
//
// No explicit construction, as for a fork network's ledger (network-domain.ts): that rule keeps an
// outsider from making state by guessing names, and nothing outside can here. Repo passes on only what it
// allowed for its own repository, and the engine asks only about a key this object gave it.
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { Schema } from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import { matchRoute, requireAccepted, type Matched } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as Keys from "./keys.ts";
import * as KeysAudit from "./keys-audit.ts";
import * as KeysExport from "./keys-export.ts";
import * as KeysOps from "./keys-ops.ts";
import * as KeysParse from "./keys-parse.ts";
import { KEYS_ROUTES } from "./keys-routes.ts";
import * as KeysSql from "./keys-sql.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import { Shared } from "./shared.ts";
import * as Codespaces from "../codespaces/codespaces.ts";
import * as CodespacesHttp from "../codespaces/codespaces-http.ts";
import { CODESPACES_ROUTES } from "../codespaces/codespaces-routes.ts";
import * as CodespacesSql from "../codespaces/codespaces-sql.ts";
import * as CodespacesClaudeHttp from "../codespaces/codespaces-claude-http.ts";
import { CODESPACES_CLAUDE_ROUTES } from "../codespaces/codespaces-claude-routes.ts";
import * as CodespacesClaudeSql from "../codespaces/codespaces-claude-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { noteUnnamed } from "@githost/lib/object-name";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

/** Where a keys object keeps its own name: no row of its tables says it. */
const NAME = "name";

class KeysDomain extends DurableObject<Env> {
  private readonly standings = new Shared<Reach.KeyStanding>();
  /**
   * The two schemas a keys object can hold (a repository's keys with their audit log; a level's
   * codespace secrets), each checked once per wake (lib/migrate.ts Schema). A keys object has no
   * construction of its own yet: the first request its claims let in builds the one it uses.
   * Step 8 (secrets) replaces this store.
   */
  private readonly keysSchema: Schema;
  private readonly codespacesSchema: Schema;
  /** Whether this start has checked that its name is kept. */
  private kept = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Keys", ctx.id);
    this.keysSchema = new Schema(
      ctx.storage,
      [...AuditSql.migrations, ...KeysSql.migrations],
      { name: "keys" },
    );
    this.codespacesSchema = new Schema(
      ctx.storage,
      [...CodespacesSql.migrations, ...CodespacesClaudeSql.migrations],
      { name: "codespaces" },
    );
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(error);
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
    }
  }

  /** This object's name, or the one kept from an earlier start where the runtime gave none. */
  private name(): string {
    return this.ctx.id.name ?? this.ctx.storage.kv.get<string>(NAME) ?? "";
  }

  /** Keep the name for a start without one: written once, and only in an object already built. */
  private keepName(): void {
    const { name } = this.ctx.id;
    if (this.kept || name === undefined) return;
    const { kv } = this.ctx.storage;
    if (kv.get<string>(NAME) !== name) kv.put(NAME, name);
    this.kept = true;
  }

  /** The repository this object's name says it's for. */
  private home(): Keys.Home {
    const repoId = Number(/^r([1-9]\d*)$/.exec(this.name())?.[1]);
    if (!Number.isSafeInteger(repoId))
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return { repoId };
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, { keys, self: "repo" });
    if (url.pathname.startsWith("/codespaces/"))
      return await this.codespaces(request, url, opened);
    const matched = matchRoute(KEYS_ROUTES, request.method, url.pathname);
    requireAccepted(matched.route, opened);
    this.keysSchema.build();
    this.keepName();
    const access: Keys.ContextAccess = {
      context: {
        env: this.env,
        storage: this.ctx.storage,
        sql: this.ctx.storage.sql,
        ref: this.home(),
        standings: this.standings,
      },
      opened,
    };
    if (matched.route.method === "DELETE" && matched.route.path === "/")
      return await this.purge(access, await readObject(request));
    try {
      return await this.answer(request, matched, access);
    } finally {
      // What a write left to copy is sent from the alarm.
      await KeysAudit.ensureSending(this.ctx.storage);
    }
  }

  /**
   * A level's codespace secrets (codespaces-http.ts): a repository's on Repo's claim, an account's on auth's
   * for that account; a start's read on api's. Any other pairing is refused before anything is read.
   */
  private async codespaces(
    request: Request,
    url: URL,
    opened: Awaited<ReturnType<typeof getAuthClaims>>,
  ): Promise<Response> {
    const scope = Codespaces.scopeOf(this.name());
    if (scope === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    const claude = url.pathname.startsWith("/codespaces/claude/");
    const matched = matchRoute(
      claude ? CODESPACES_CLAUDE_ROUTES : CODESPACES_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(matched.route, opened);
    CodespacesHttp.requireScope(scope, opened);
    this.codespacesSchema.build();
    this.keepName();
    if (claude)
      return await CodespacesClaudeHttp.answer(
        { storage: this.ctx.storage, sql: this.ctx.storage.sql },
        request,
        matched,
        opened,
      );
    return await CodespacesHttp.answer(
      {
        env: this.env,
        storage: this.ctx.storage,
        sql: this.ctx.storage.sql,
        scope,
      },
      request,
      url,
      matched,
      opened,
    );
  }

  /** DELETE /: 204 once the object is empty; 409 `audit-not-sent` until the copies of its log have arrived. */
  private async purge(
    access: Keys.ContextAccess,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const { storage } = this.ctx;
    if (!KeysOps.purged(access, KeysParse.parsePurge(body), Date.now())) {
      await KeysAudit.ensureSending(storage);
      throw new HttpError({
        status: 409,
        type: "audit-not-sent",
        message: "The keys' audit log is still being copied to its owner",
      });
    }
    await storage.deleteAlarm();
    await storage.deleteAll();
    this.keysSchema.forget();
    this.codespacesSchema.forget();
    this.kept = false;
    return noContent();
  }

  /** Copies of the audit log, a page an alarm (keys-audit.ts). */
  override async alarm(): Promise<void> {
    const { storage } = this.ctx;
    if (!this.keysSchema.built()) return;
    await KeysAudit.sendCopies(this.env, storage);
  }

  private async answer(
    request: Request,
    { route, params }: Matched,
    access: Keys.ContextAccess,
  ): Promise<Response> {
    const ref = { number: Number(params["number"]) };
    const agentId = Number(params["agentId"]);
    switch (route.method + " " + route.path) {
      case "PUT /owner":
        KeysOps.moved(
          access,
          KeysParse.parseMoved(await readObject(request)),
          Date.now(),
        );
        return noContent();
      case "GET /keys":
        return json(KeysOps.list(access));
      case "POST /keys": {
        const body = KeysParse.parseSave(await readObject(request));
        return json(await KeysOps.save(access, body, Date.now()), 201);
      }
      case "GET /keys/:number(\\d+)":
        return json(KeysOps.view(access, ref));
      case "GET /keys/:number(\\d+)/uses":
        return json(
          KeysOps.used(
            access,
            ref,
            new URL(request.url).searchParams.get("after"),
          ),
        );
      case "PUT /keys/:number(\\d+)": {
        const body = KeysParse.parseChange(await readObject(request));
        return json(await KeysOps.change(access, ref, body, Date.now()));
      }
      case "DELETE /keys/:number(\\d+)":
        KeysOps.remove(
          access,
          ref,
          KeysParse.parseWrite(await readObject(request)),
          Date.now(),
        );
        return noContent();
      case "PUT /keys/:number(\\d+)/workflows": {
        const body = KeysParse.parseWorkflows(await readObject(request));
        return json(KeysOps.giveWorkflows(access, ref, body, Date.now()));
      }
      case "DELETE /keys/:number(\\d+)/workflows":
        KeysOps.takeWorkflows(
          access,
          ref,
          KeysParse.parseWrite(await readObject(request)),
          Date.now(),
        );
        return noContent();
      case "PUT /keys/:number(\\d+)/mirror":
        return json(
          KeysOps.giveMirror(
            access,
            ref,
            KeysParse.parseWrite(await readObject(request)),
            Date.now(),
          ),
        );
      case "DELETE /keys/:number(\\d+)/mirror":
        KeysOps.takeMirror(
          access,
          ref,
          KeysParse.parseWrite(await readObject(request)),
          Date.now(),
        );
        return noContent();
      case "GET /mirror/:name":
        return json(KeysOps.mirrorKey(access, params["name"] ?? ""));
      case "PUT /keys/:number(\\d+)/users/:agentId(\\d+)": {
        const body = KeysParse.parseGive(await readObject(request));
        return json(await KeysOps.give(access, ref, agentId, body, Date.now()));
      }
      case "DELETE /keys/:number(\\d+)/users/:agentId(\\d+)":
        KeysOps.takeAway(
          access,
          ref,
          agentId,
          KeysParse.parseWrite(await readObject(request)),
          Date.now(),
        );
        return noContent();
      case "GET /agents/:agentId(\\d+)":
        return json(KeysOps.givenTo(access, agentId, Date.now()));
      case "POST /asks":
        return json(
          KeysOps.ask(
            access,
            KeysParse.parseAsk(await readObject(request)),
            Date.now(),
          ),
          201,
        );
      case "GET /asks":
        return json(KeysOps.asks(access));
      case "PUT /asks/:id(\\d+)":
        return json(
          await KeysOps.answer(
            access,
            Number(params["id"]),
            KeysParse.parseAnswer(await readObject(request)),
            Date.now(),
          ),
        );
      case "DELETE /asks/:id(\\d+)":
        return json(KeysOps.decline(access, Number(params["id"])));
      case "PUT /asks/:id(\\d+)/told":
        KeysOps.told(
          access,
          Number(params["id"]),
          KeysParse.parseTold(await readObject(request)),
        );
        return noContent();
      case "GET /held":
        return json(await KeysOps.held(access));
      case "POST /use": {
        const body = await readObject(request);
        // The engine says whose uses these are by its claim: an agent's (`key`, for it), a job's, or the
        // repository's mirror's.
        const claims = access.opened?.claims;
        const purpose = claims?.kind === "service" ? claims.purpose : undefined;
        if (purpose === "job-key")
          return json(
            KeysOps.jobUse(access, KeysParse.parseJobUse(body), Date.now()),
          );
        if (purpose === "mirror-key")
          return json(
            KeysOps.mirrorUse(
              access,
              KeysParse.parseMirrorUse(body),
              Date.now(),
            ),
          );
        return json(await KeysOps.use(access, KeysParse.parseUse(body)));
      }
      case "PUT /jobs/:jobId(\\d+)":
        return json(
          KeysOps.startJob(
            access,
            Number(params["jobId"]),
            KeysParse.parseJob(await readObject(request)),
            Date.now(),
          ),
        );
      case "DELETE /jobs/:jobId(\\d+)":
        KeysOps.endJob(access, Number(params["jobId"]));
        return noContent();
      case "GET /export/keys":
        return json(KeysExport.exportKeys(access.context));
      case "GET /export/users":
        return json(
          KeysExport.exportUsers(
            access.context,
            new URL(request.url).searchParams.get("after"),
          ),
        );
      case "GET /export/used":
        return json(
          KeysExport.exportUsed(
            access.context,
            new URL(request.url).searchParams.get("after"),
          ),
        );
      case "POST /restore/keys":
        return json(
          KeysExport.restoreKeys(
            access,
            KeysParse.parseRestoreKeys(await readObject(request)),
            Date.now(),
          ),
        );
      case "POST /restore/users":
        return json(
          KeysExport.restoreUsers(
            access,
            KeysParse.parseRestoreUsers(await readObject(request)),
            Date.now(),
          ),
        );
      case "POST /restore/used":
        return json(
          KeysExport.restoreUsed(
            access,
            KeysParse.parseRestoreUsed(await readObject(request)),
          ),
        );
      default:
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(KeysDomain);

export { KeysDomain };
