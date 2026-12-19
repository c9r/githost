// The Project Domain's Durable Object (backend-domain): one Project, `p<id>` (projects.ts).
//
// Constructed explicitly, by its owner's Tenant (POST / under repo's `projects` seal) or a backup's
// restore (projects-restore.ts), once the directory has numbered it: a guessed name reaches an object
// that answers 404 and keeps nothing. No queue: its alarm sends the audit log's copies, runs
// auto-archive, and ends an export or a restore left open. Each call is one transaction over its own
// rows, and what it reaches beyond
// them (the owner's Tenant, an item's Repo, the directory) it reaches in the request, a fixed number
// of times (projects-routes.ts).
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
  type OpenedClaims,
} from "@githost/lib/claims";
import { reads } from "@githost/directory/d1";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as DirectoryProjects from "@githost/directory/projects";
import { namedByIds } from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { Schema, type Migration } from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import { afterOf } from "../export/export-http.ts";
import { migrateUnderExport } from "../export/export-migrate.ts";
import * as ExportSql from "../export/export-sql.ts";
import * as IssuesClient from "../issues/issues-client.ts";
import * as ProjectItemsClient from "../project-items/project-items-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as RepoClient from "../repo/repo-client.ts";
import { matchRoute, requireAccepted, type Matched } from "../route-guard.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as Projects from "./projects.ts";
import * as ProjectsAudit from "./projects-audit.ts";
import * as ProjectsExport from "./projects-export.ts";
import { requireAdministrator } from "./projects-export.ts";
import * as ProjectsRestore from "./projects-restore.ts";
import * as ProjectsOps from "./projects-ops.ts";
import * as ProjectsParse from "./projects-parse.ts";
import { PROJECTS_ROUTES, underMcp } from "./projects-routes.ts";

/** The owner's Tenant constructing the Project (projects-routes.ts CONSTRUCT). */
const CONSTRUCT_SEAL = { iss: ["repo"], purpose: "projects" } as const;
import * as ProjectsSql from "./projects-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

/** A Project nobody made: answered as one that isn't there, and nothing is written. */
const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The principal the claims name, as a Project shows a person; undefined for a stranger. Bare, or
 * under mcp's service claim on its seal (S(mcp, projects), projects-routes.ts underMcp).
 */
function callerOf(
  opened: OpenedClaims | undefined,
): Projects.ProjectPerson | undefined {
  const c = underMcp(opened)?.claims ?? opened?.claims;
  if (c === undefined) return undefined;
  if (c.kind === "user" || c.kind === "connector")
    return { id: c.id, login: c.login, type: "User" };
  if (c.kind === "agent") return { id: c.id, login: c.login, type: "Bot" };
  return undefined;
}

/**
 * The caller's own seal, passed on to the Tenant and Repos it asks: the request's, or the one a
 * mcp's service claim acts on, so those Domains judge the caller as they would bare.
 */
const sealOf = (
  request: Request,
  opened: OpenedClaims | undefined,
): string | undefined =>
  underMcp(opened)?.seal ??
  /^Bearer (.+)$/i
    .exec(request.headers.get("Authorization") ?? "")?.[1]
    ?.trim();

/**
 * An issue's Repo, for its project-items routes: repo's own claim S(repo, project-items), on the
 * caller's seal, so the Repo reads the issue as the caller may.
 */
async function membershipAccess(
  env: Env,
  seal: string | undefined,
): Promise<ProjectItemsClient.Access> {
  if (seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Sign in to change a Project",
    });
  return {
    RepoDomain: env.RepoDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "project-items", on: seal },
      rid: crypto.randomUUID(),
    }),
  };
}

/** The ports a request reaches through, on the caller's seal. */
function portsOf(env: Env, seal: string | undefined): ProjectsOps.ProjectPorts {
  const directory = reads(env.directory);
  const writer = { reads: directory, expected: DIRECTORY_MIGRATIONS.length };
  const repo = { RepoDomain: env.RepoDomain, token: seal };
  return {
    standing: (ownerId, repos) =>
      TenantClient.standingWith(
        { TenantDomain: env.TenantDomain, token: seal },
        { tenantId: ownerId },
        repos,
      ),
    issue: (repoId, number) => IssuesClient.get(repo, repoId, number),
    texts: async (repoId, numbers) =>
      (await IssuesClient.texts(repo, repoId, numbers)).texts,
    open: (repoId, issue) => IssuesClient.open(repo, repoId, issue),
    makeProject: (ownerId, make) =>
      TenantClient.createProject(
        { TenantDomain: env.TenantDomain, token: seal },
        { tenantId: ownerId },
        make,
      ),
    joinMany: async (repoId, b) =>
      ProjectItemsClient.joinMany(await membershipAccess(env, seal), repoId, b),
    join: async (repoId, number, m) =>
      ProjectItemsClient.join(
        await membershipAccess(env, seal),
        repoId,
        number,
        m,
      ),
    folder: async (repoId, projectId, path) =>
      ProjectItemsClient.folder(
        await membershipAccess(env, seal),
        repoId,
        projectId,
        path,
      ),
    autoAdd: async (repoId, projectId, on) =>
      ProjectItemsClient.autoAdd(
        await membershipAccess(env, seal),
        repoId,
        projectId,
        on,
      ),
    folderWrites: async (repoId, projectId) =>
      ProjectItemsClient.writes(
        await membershipAccess(env, seal),
        repoId,
        projectId,
      ),
    unfolder: async (repoId, projectId) =>
      ProjectItemsClient.folder(
        await membershipAccess(env, seal),
        repoId,
        projectId,
        null,
      ),
    status: async (repoId, number, m) =>
      ProjectItemsClient.status(
        await membershipAccess(env, seal),
        repoId,
        number,
        m,
      ),
    leave: async (repoId, number, projectId) =>
      ProjectItemsClient.leave(
        await membershipAccess(env, seal),
        repoId,
        number,
        projectId,
      ),
    agentsGone: async (ids) => {
      const named = await namedByIds(directory, ids);
      const gone = new Map<number, "retired" | "revoked">();
      for (const [id, a] of named.agents)
        if (a.retiredAt !== undefined) gone.set(id, "retired");
        else if (a.revoked) gone.set(id, "revoked");
      return gone;
    },
    people: async (ids) => {
      const named = await namedByIds(directory, ids);
      return ids.flatMap((id): Projects.ProjectPerson[] => {
        const a = named.accounts.get(id);
        if (a !== undefined)
          return [
            {
              id,
              login: a.login,
              type:
                a.type === "Organization"
                  ? "Organization"
                  : a.type === "Bot"
                    ? "Bot"
                    : "User",
            },
          ];
        const g = named.agents.get(id);
        return g === undefined ? [] : [{ id, login: g.login, type: "Bot" }];
      });
    },
    repoPermission: async (repoId) => {
      const view = await RepoClient.get(repo, repoId);
      return view.visitor === true ? null : view.permission;
    },
    indexSet: (p) =>
      DirectoryProjects.setProject(writer, p.id, {
        title: p.title,
        public: p.public,
        closed: p.closedAt !== null,
        folder: p.folder ?? undefined,
        shortDescription: p.shortDescription ?? undefined,
        readme: p.readme ?? undefined,
        template: p.template,
      }),
    indexCounts: (id, counts) =>
      DirectoryProjects.setCounts(writer, id, counts),
    indexRelease: (id) => DirectoryProjects.releaseProject(writer, id),
    indexLink: (id, repoId, linked) =>
      DirectoryProjects.setLink(writer, id, repoId, linked),
  };
}

/** The audit log's, the Project's own, then its audit triggers (projects-audit.ts). */
const MIGRATIONS: readonly Migration[] = [
  ...AuditSql.migrations,
  ...ProjectsSql.migrations,
  ...ProjectsAudit.migrations,
  ...ExportSql.migrations,
];

class ProjectDomain extends DurableObject<Env> {
  /**
   * MIGRATIONS, checked once per wake (lib/migrate.ts Schema). Built by `POST /`, or by a restore's
   * commit: a Project nobody made has none.
   */
  readonly schema: Schema;

  /**
   * The object's SQL, the same one for its life: what it keeps of its fields and views while it's
   * awake is kept by it (projects-sql.ts Kept), and `storage.sql` may give a new one each time.
   */
  readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Project", ctx.id);
    this.sql = ctx.storage.sql;
    this.schema = new Schema(ctx.storage, MIGRATIONS, {
      apply: migrateUnderExport,
    });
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

  /**
   * Copies of the audit log, a page an alarm (projects-audit.ts), auto-archive when it's due, a page of
   * open_values' filling, then the end of an export or a restore left open, each of which sets the alarm again for its own time.
   * At most 3 subrequests (routes.ts ALARM_BUDGETS).
   */
  override async alarm(): Promise<void> {
    const { env } = this;
    const { storage } = this.ctx;
    const built = this.schema.built();
    if (built) {
      await ProjectsAudit.sendCopies(env, storage);
      try {
        await ProjectsOps.archiveDue(
          storage.sql,
          portsOf(env, undefined).indexCounts,
          Date.now(),
        );
      } catch (error) {
        // What it archived stays; the directory's counts catch up with the Project's next change.
        console.error("project auto-archive:", error);
      }
      ProjectsSql.fillOpenValues(storage.sql);
      await ProjectsExport.expire(storage);
    }
    await ProjectsRestore.expire(env, storage, built);
    if (this.schema.built()) await this.schedule();
  }

  /** The alarm, no later than auto-archive is next due, and at once while open_values has pages left. */
  private async schedule(): Promise<void> {
    const due = ProjectsSql.openValuesPending(this.sql)
      ? Date.now()
      : ProjectsOps.archiveNext(this.sql);
    if (due === null) return;
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > due) await this.ctx.storage.setAlarm(due);
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, { keys, self: "repo" });
    const matched = matchRoute(PROJECTS_ROUTES, request.method, url.pathname);
    requireAccepted(matched.route, opened);
    if (matched.route.path.startsWith("/restore")) {
      requireAdministrator(opened);
      const answer = await this.restore(request, opened, matched);
      // A restore's commit builds the Project: its auto-archive, if on, is due again from here.
      if (this.schema.built()) await this.schedule();
      return answer;
    }
    const constructing =
      matched.route.method === "POST" && matched.route.path === "/";
    if (constructing) this.schema.build();
    else if (!this.schema.built()) return notFound();
    try {
      return await this.answer(request, opened, matched);
    } finally {
      // What a change left to copy is sent from the alarm; a deleted Project has nothing left.
      if (matched.route.method !== "DELETE" || matched.route.path !== "/") {
        await ProjectsAudit.ensureSending(this.ctx.storage);
        if (matched.route.method !== "GET" && this.schema.built())
          ProjectsOps.archiveSoon(this.sql, Date.now());
        await this.schedule();
      }
    }
  }

  /**
   * A Project brought back from a backup (projects-restore.ts), in an object no Project is made in
   * yet: until its commit builds one, every other route here answers 404.
   */
  private async restore(
    request: Request,
    opened: OpenedClaims | undefined,
    { route, params }: Matched,
  ): Promise<Response> {
    const { env } = this;
    const { storage } = this.ctx;
    const id = params["restore"] ?? "";
    switch (route.method + " " + route.path) {
      case "POST /restore": {
        const s = ProjectsRestore.parseStart(await readObject(request));
        if (this.ctx.id.name !== Projects.projectName(s.id))
          throw new HttpError({
            status: 400,
            type: "wrong-project",
            message: "The body names another Project",
          });
        if (this.schema.built())
          throw new HttpError({
            status: 409,
            type: "constructed",
            message: "This Project is made already",
          });
        return json(await ProjectsRestore.start(storage, s, MIGRATIONS), 201);
      }
      case "POST /restore/:restore/tables/:table": {
        const page = ProjectsRestore.parseRows(await readObject(request));
        return json(
          await ProjectsRestore.rows(
            env,
            storage,
            id,
            params["table"] ?? "",
            page.columns,
            page.rows,
          ),
        );
      }
      case "POST /restore/:restore/commit": {
        const made = await ProjectsRestore.commit(env, storage, id, {
          actor: Audit.actorOf(opened),
          list: MIGRATIONS,
          auditList: AuditSql.migrations,
          build: () => {
            this.schema.build();
          },
        });
        // Its fields and views were written under it: nothing kept from before stands.
        ProjectsSql.forget(this.sql);
        await ProjectsAudit.ensureSending(storage);
        return json(made);
      }
      case "POST /restore/:restore/repositories/:repoId(\\d+)":
        await ProjectsRestore.repository(
          env,
          storage,
          id,
          Number(params["repoId"]),
        );
        return noContent();
      case "DELETE /restore/:restore":
        await ProjectsRestore.drop(env, storage, id, this.schema.built());
        ProjectsSql.forget(this.sql);
        return noContent();
      default:
        return notFound();
    }
  }

  private async answer(
    request: Request,
    opened: OpenedClaims | undefined,
    { route, params }: Matched,
  ): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.sql;
    const now = Date.now();
    const key = route.method + " " + route.path;
    if (key === "POST /") {
      requireService(opened, CONSTRUCT_SEAL);
      if (ProjectsSql.selectProject(sql) !== undefined)
        throw new HttpError({
          status: 409,
          type: "constructed",
          message: "This Project is made already",
        });
      const made = ProjectsParse.parseCreate(await readObject(request));
      if (
        !isNamed(
          this.env.ProjectDomain,
          this.ctx.id,
          Projects.projectName(made.id),
        )
      )
        throw new HttpError({
          status: 400,
          type: "wrong-project",
          message: "The body names another Project",
        });
      // Its creator is its admin, as on GitHub (githost#133): the entry's act is the Tenant's call.
      const project = ProjectsAudit.act(
        this.ctx.storage,
        {
          actor: Audit.actorOf(opened),
          ownerId: made.ownerId,
          now,
          from: { act: null, why: "project-made" },
        },
        () => ProjectsOps.create(sql, made, now),
      );
      await DirectoryProjects.setCounts(
        {
          reads: reads(this.env.directory),
          expected: DIRECTORY_MIGRATIONS.length,
        },
        project.id,
        {
          items: ProjectsSql.countOpenItems(sql),
          fields: ProjectsSql.countFields(sql),
        },
      );
      // A copy's description and README, for the directory's lists (1).
      if (made.template !== null)
        await DirectoryProjects.setProject(
          {
            reads: reads(this.env.directory),
            expected: DIRECTORY_MIGRATIONS.length,
          },
          project.id,
          {
            title: project.title,
            public: project.public,
            closed: false,
            folder: undefined,
            shortDescription: project.shortDescription ?? undefined,
            readme: project.readme ?? undefined,
            template: false,
          },
        );
      return json(project, 201);
    }
    const ctx: ProjectsOps.ProjectContext = {
      sql,
      storage: this.ctx.storage,
      actor: Audit.actorOf(opened),
      ports: portsOf(this.env, sealOf(request, opened)),
      caller: callerOf(opened),
      now,
    };
    const itemId = Number(params["itemId"]);
    const fieldId = Number(params["fieldId"]);
    const viewNumber = Number(params["viewNumber"]);
    switch (key) {
      case "GET /":
        return json(await ProjectsOps.view(ctx));
      case "PATCH /":
        return json(
          await ProjectsOps.patch(
            ctx,
            ProjectsParse.parsePatch(await readObject(request)),
          ),
        );
      case "DELETE /": {
        // Its audit log goes with it, so its copies reach the owner's Tenant first (one call).
        if (!(await ProjectsAudit.sendCopies(this.env, this.ctx.storage)))
          throw new HttpError({
            status: 409,
            type: "audit-not-sent",
            message:
              "The Project's audit log is still being copied to its owner: try again shortly",
          });
        const gone = await ProjectsOps.remove(ctx);
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        ProjectsSql.forget(this.sql);
        this.schema.forget();
        return json(gone);
      }
      case "POST /export":
        requireAdministrator(opened);
        return json(
          await ProjectsExport.start(this.env, this.ctx.storage),
          201,
        );
      case "GET /export/:export":
        requireAdministrator(opened);
        return json(ProjectsExport.manifest(sql, params["export"] ?? ""));
      case "GET /export/:export/tables/:table":
        requireAdministrator(opened);
        return json(
          await ProjectsExport.page(
            this.env,
            sql,
            params["export"] ?? "",
            params["table"] ?? "",
            afterOf(url),
          ),
        );
      case "DELETE /export/:export":
        requireAdministrator(opened);
        ProjectsExport.drop(this.ctx.storage, params["export"] ?? "");
        return noContent();
      case "PUT /links/:repoId(\\d+)":
        await ProjectsOps.link(ctx, Number(params["repoId"]), true);
        return noContent();
      case "DELETE /links/:repoId(\\d+)":
        await ProjectsOps.link(ctx, Number(params["repoId"]), false);
        return noContent();
      case "GET /fields":
        return json(await ProjectsOps.fields(ctx));
      case "POST /fields":
        return json(
          await ProjectsOps.createField(
            ctx,
            ProjectsParse.parseFieldCreate(await readObject(request)),
          ),
          201,
        );
      case "GET /fields/:fieldId(\\d+)":
        return json(await ProjectsOps.field(ctx, fieldId));
      case "GET /fields/:fieldId(\\d+)/use":
        return json(await ProjectsOps.fieldUse(ctx, fieldId));
      case "PATCH /fields/:fieldId(\\d+)":
        return json(
          await ProjectsOps.patchField(
            ctx,
            fieldId,
            ProjectsParse.parseFieldPatch(await readObject(request)),
          ),
        );
      case "PATCH /fields/:fieldId(\\d+)/option":
        return json(
          await ProjectsOps.patchOption(
            ctx,
            fieldId,
            ProjectsParse.parseOptionPatch(await readObject(request)),
          ),
        );
      case "DELETE /fields/:fieldId(\\d+)":
        return json(await ProjectsOps.deleteField(ctx, fieldId));
      case "GET /items":
        return json(
          await ProjectsOps.items(ctx, ProjectsParse.parseItemsQuery(url)),
        );
      case "GET /items/texts":
        return json(
          await ProjectsOps.texts(ctx, ProjectsParse.parseTextItems(url)),
        );
      case "GET /items/contains":
        return json(
          await ProjectsOps.contains(ctx, ProjectsParse.parseContains(url)),
        );
      case "GET /archive":
        return json(
          await ProjectsOps.archive(ctx, ProjectsParse.parseArchiveQuery(url)),
        );
      case "POST /archive":
        return json(
          await ProjectsOps.setArchived(
            ctx,
            ProjectsParse.parseArchiveSet(await readObject(request)),
          ),
        );
      case "POST /items":
        return json(
          await ProjectsOps.addItem(
            ctx,
            ProjectsParse.parseItemAdd(await readObject(request)),
          ),
          201,
        );
      case "POST /items/batch":
        return json(
          await ProjectsOps.addItems(
            ctx,
            ProjectsParse.parseItemsAdd(await readObject(request)),
          ),
          201,
        );
      case "POST /drafts":
        return json(
          await ProjectsOps.addDraft(
            ctx,
            ProjectsParse.parseDraftAdd(await readObject(request)),
          ),
          201,
        );
      case "GET /template":
        return json(
          await ProjectsOps.template(
            ctx,
            url.searchParams.get("drafts") === "1",
          ),
        );
      case "POST /copy":
        return json(
          await ProjectsOps.copy(
            ctx,
            ProjectsParse.parseCopy(await readObject(request)),
          ),
          201,
        );
      case "GET /workflows":
        return json(await ProjectsOps.workflows(ctx));
      case "PATCH /workflows/:workflowNumber(\\d+)":
        return json(
          await ProjectsOps.patchWorkflow(
            ctx,
            Number(params["workflowNumber"]),
            ProjectsParse.parseWorkflowPatch(await readObject(request)),
          ),
        );
      case "GET /insights":
        return json(
          await ProjectsOps.insights(
            ctx,
            ProjectsParse.parseInsightsQuery(url),
          ),
        );
      case "POST /charts":
        return json(
          {
            number: await ProjectsOps.createChart(
              ctx,
              ProjectsParse.parseChartSave(await readObject(request)),
            ),
          },
          201,
        );
      case "PATCH /charts/:chartNumber(\\d+)":
        return json({
          number: await ProjectsOps.patchChart(
            ctx,
            Number(params["chartNumber"]),
            ProjectsParse.parseChartPatch(await readObject(request)),
          ),
        });
      case "DELETE /charts/:chartNumber(\\d+)":
        await ProjectsOps.deleteChart(ctx, Number(params["chartNumber"]));
        return noContent();
      case "POST /items/:itemId(\\d+)/convert":
        return json(
          await ProjectsOps.convertDraft(
            ctx,
            itemId,
            ProjectsParse.parseItemConvert(await readObject(request)),
          ),
        );
      case "GET /items/:itemId(\\d+)":
        return json(await ProjectsOps.item(ctx, itemId));
      case "PATCH /items/:itemId(\\d+)": {
        const p = ProjectsParse.parseItemPatch(await readObject(request));
        return await conflictAware(() => ProjectsOps.patchItem(ctx, itemId, p));
      }
      case "PUT /items/:itemId(\\d+)/position": {
        const m = ProjectsParse.parsePosition(await readObject(request));
        return await conflictAware(() => ProjectsOps.moveItem(ctx, itemId, m));
      }
      case "DELETE /items/:itemId(\\d+)":
        return json(await ProjectsOps.deleteItem(ctx, itemId));
      case "PUT /folder":
        return json(
          await ProjectsOps.setFolder(
            ctx,
            ProjectsParse.parseFolder(await readObject(request)),
          ),
        );
      case "DELETE /folder":
        return json(await ProjectsOps.setFolder(ctx, null));
      case "GET /views":
        return json(await ProjectsOps.views(ctx));
      case "POST /views":
        return json(
          await ProjectsOps.createView(
            ctx,
            ProjectsParse.parseViewCreate(await readObject(request)),
          ),
          201,
        );
      case "GET /views/:viewNumber(\\d+)":
        return json(await ProjectsOps.viewOne(ctx, viewNumber));
      case "PATCH /views/:viewNumber(\\d+)":
        return json(
          await ProjectsOps.patchView(
            ctx,
            viewNumber,
            ProjectsParse.parseViewPatch(await readObject(request)),
          ),
        );
      case "PATCH /views/:viewNumber(\\d+)/column":
        return json(
          await ProjectsOps.patchColumn(
            ctx,
            viewNumber,
            ProjectsParse.parseColumnPatch(await readObject(request)),
          ),
        );
      case "DELETE /views/:viewNumber(\\d+)":
        return json(await ProjectsOps.deleteView(ctx, viewNumber));
      case "GET /views/:viewNumber(\\d+)/grid":
        return json(
          await ProjectsOps.grid(
            ctx,
            viewNumber,
            ProjectsParse.parseGridQuery(url),
          ),
        );
      case "GET /access":
        return json(await ProjectsOps.access(ctx));
      case "PUT /base-role":
        return json(
          await ProjectsOps.setBaseRole(
            ctx,
            ProjectsParse.parseBaseRole(await readObject(request)),
          ),
        );
      case "PUT /collaborators":
        return json(
          await ProjectsOps.updateCollaborators(
            ctx,
            ProjectsParse.parseCollaborators(await readObject(request)),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/page":
        return json(
          await ProjectsOps.page(
            ctx,
            viewNumber,
            ProjectsParse.parseViewPageQuery(url),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/roadmap":
        return json(
          await ProjectsOps.roadmap(
            ctx,
            viewNumber,
            ProjectsParse.parseRoadmapQuery(url),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/items":
        return json(
          await ProjectsOps.viewItems(
            ctx,
            viewNumber,
            ProjectsParse.parseViewItemsQuery(url),
          ),
        );
      case "PUT /workflows/auto-archive":
        return json(
          await ProjectsOps.setAutoArchive(
            ctx,
            ProjectsParse.parseAutoArchive(await readObject(request)),
          ),
        );
      case "POST /workflows/auto-add":
        return json(
          await ProjectsOps.createAutoAdd(
            ctx,
            ProjectsParse.parseAutoAdd(await readObject(request)),
          ),
          201,
        );
      case "PATCH /workflows/auto-add/:autoAddNumber(\\d+)":
        return json(
          await ProjectsOps.patchAutoAdd(
            ctx,
            Number(params["autoAddNumber"]),
            ProjectsParse.parseAutoAddPatch(await readObject(request)),
          ),
        );
      case "DELETE /workflows/auto-add/:autoAddNumber(\\d+)":
        return json(
          await ProjectsOps.deleteAutoAdd(ctx, Number(params["autoAddNumber"])),
        );
      case "PUT /items/offer":
        return json(
          await ProjectsOps.offered(
            ctx,
            ProjectsParse.parseFactsTold(await readObject(request)),
          ),
        );
      case "PUT /items/facts":
        return json(
          await ProjectsOps.contentChanged(
            ctx,
            ProjectsParse.parseFactsTold(await readObject(request)),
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

/**
 * A write's answer, or 409 `conflict` with the item as it is now when githost's web's `expect`
 * found it changed (ItemConflict).
 */
async function conflictAware(
  write: () => Promise<Projects.ChangedItem>,
): Promise<Response> {
  try {
    return json(await write());
  } catch (e) {
    if (!(e instanceof ProjectsOps.ItemConflict)) throw e;
    return json({ type: "conflict", message: e.message, ...e.now }, 409);
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(ProjectDomain);

export { ProjectDomain };
