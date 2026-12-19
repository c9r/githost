// What a Project does (projects.ts): who may, then the change, over the object's own tables. Every
// call reaches beyond the object only through its ports, each one subrequest: the owner's Tenant for
// the caller's standing, an item's Repo for its facts, the directory for logins and the index.
import { HttpError } from "@githost/lib/http-error";
import type * as Issues from "../issues/issues.ts";
import * as Projects from "./projects.ts";
import * as ProjectsBurnup from "./projects-burnup.ts";
import * as ProjectsFilter from "./projects-filter.ts";
import * as ProjectsGrid from "./projects-grid.ts";
import * as ProjectsSql from "./projects-sql.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import * as ProjectsAudit from "./projects-audit.ts";

/** What a Project reaches beyond itself, each one subrequest, on the caller's own seal. */
interface ProjectPorts {
  /**
   * The caller's standing with the owner, and which of `repos` (items' repositories) it reads there
   * (the owner's Tenant, POST /projects/standing).
   */
  readonly standing: (
    ownerId: number,
    repos: readonly number[],
  ) => Promise<Projects.StandingAnswer>;
  /** An issue or pull request, as the caller may read it (its Repo's GET /issues/:n). */
  readonly issue: (repoId: number, number: number) => Promise<Issues.Val>;
  /**
   * The same read, recording in its Repo that it's item `itemId` here, in the same call (POST
   * /project-items/:n): from then on its Repo tells this Project when it changes (PUT /items/facts).
   */
  readonly join: (
    repoId: number,
    number: number,
    m: { readonly projectId: number; readonly itemId: number },
  ) => Promise<Projects.JoinAnswer>;
  /**
   * A new issue, opened as the caller in its Repo (POST /issues): a draft converted. Its Repo
   * decides whether the caller may.
   */
  readonly open: (
    repoId: number,
    issue: {
      readonly title: string;
      readonly body: string;
      readonly assignees: readonly number[];
    },
  ) => Promise<{ readonly number: number }>;
  /** A new Project made by its owner's Tenant (POST /projects), as the caller: a copy. */
  readonly makeProject: (
    ownerId: number,
    make: {
      readonly title: string;
      readonly ownerLogin: string;
      readonly template: Projects.ProjectTemplate;
    },
  ) => Promise<Projects.ProjectVal>;
  /** A repository told the Project is its folder `path`'s board (PUT /project-items/folders/:id). */
  readonly folder: (
    repoId: number,
    projectId: number,
    path: string,
  ) => Promise<void>;
  /**
   * A repository told the Project adds from it by itself, judged as the caller reads it, or no
   * longer does (PUT or DELETE /project-items/auto/:id).
   */
  readonly autoAdd: (
    repoId: number,
    projectId: number,
    on: boolean,
  ) => Promise<void>;
  /** The folder's repository judging a write to this folder-Project's items (the path rule). */
  readonly folderWrites: (repoId: number, projectId: number) => Promise<void>;
  /** A repository told the Project is no longer a folder's board there. */
  readonly unfolder: (repoId: number, projectId: number) => Promise<void>;
  /** Its Repo told the item's Status (PUT /project-items/:n/:projectId). */
  readonly status: (
    repoId: number,
    number: number,
    m: {
      readonly projectId: number;
      readonly itemId: number;
      readonly status: Projects.ItemStatus;
    },
  ) => Promise<void>;
  /** Its Repo forgets that it's an item here (DELETE /project-items/:n/:projectId). */
  readonly leave: (
    repoId: number,
    number: number,
    projectId: number,
  ) => Promise<void>;
  /**
   * Up to MAX_BATCH_ADD of one repository's issues read as the caller reads them, and joined, each
   * with its Status, in one call (POST /project-items/batch).
   */
  readonly joinMany: (
    repoId: number,
    b: Projects.BatchJoin,
  ) => Promise<Projects.BatchJoinAnswer>;
  /** Accounts by id, as the directory names them; one not there is left out. */
  readonly people: (
    ids: readonly number[],
  ) => Promise<readonly Projects.ProjectPerson[]>;
  /**
   * The caller's permission on the repository, as its Repo's GET / computes it (can(), the caller's
   * grant and token included); null when it reads it only as a visitor. Throws as the Repo answered
   * (404 for one it can't read).
   */
  readonly repoPermission: (
    repoId: number,
  ) => Promise<Projects.RepoPermission | null>;
  /**
   * The text of the repository's issues and pull requests with these numbers, as the caller may read
   * them (1). Throws as the Repo answered (404 for one the caller can't read).
   */
  readonly texts: (
    repoId: number,
    numbers: readonly number[],
  ) => Promise<Issues.Texts["texts"]>;
  /**
   * Which of these agents are retired or revoked, as the directory has them: one read. At most
   * the Project's MAX_COLLABORATORS and as many again in the change, well within MAX_NAMED.
   */
  readonly agentsGone: (
    ids: readonly number[],
  ) => Promise<ReadonlyMap<number, "retired" | "revoked">>;
  /** The directory's row: title, visibility, state and folder now. */
  readonly indexSet: (p: Projects.ProjectVal) => Promise<void>;
  /** The directory's counts: items not archived, and fields. */
  readonly indexCounts: (
    id: number,
    counts: { readonly items: number; readonly fields: number },
  ) => Promise<void>;
  /** The directory forgets the Project. */
  readonly indexRelease: (id: number) => Promise<void>;
  /** The directory links or unlinks a repository. */
  readonly indexLink: (
    id: number,
    repoId: number,
    linked: boolean,
  ) => Promise<void>;
}

/** Who asks: a principal by its claims, or no one (a signed-out reader). */
type ProjectCaller = Projects.ProjectPerson | undefined;

interface ProjectContext {
  readonly sql: SqlStorage;
  /** For an act the audit log records (projects-audit.ts). */
  readonly storage: DurableObjectStorage;
  /** Who the claims say acts, for the audit log. */
  readonly actor: Audit.Actor;
  readonly ports: ProjectPorts;
  readonly caller: ProjectCaller;
  readonly now: number;
}

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

function projectOf(ctx: ProjectContext): Projects.ProjectVal {
  return ProjectsSql.selectProject(ctx.sql) ?? notFound();
}

/** The repositories of the items a caller is about to be shown, which the caller must read to see them. */
type Readable = ReadonlySet<number>;

/**
 * The caller's role here: the owner's owners admin; an organization's members its base role; anyone
 * reads a public Project. And which of `repos`, the repositories of the items it's about to be shown,
 * it reads. One Tenant call for a principal, or for a stranger shown items; none for a stranger shown
 * none.
 */
async function roleOf(
  ctx: ProjectContext,
  p: Projects.ProjectVal,
  repos: readonly number[],
): Promise<{
  readonly role: Projects.ProjectRole | "none";
  readonly readable: Readable;
}> {
  const answer: Projects.StandingAnswer =
    ctx.caller === undefined && repos.length === 0
      ? { standing: "outside", readable: [], cap: null }
      : await ctx.ports.standing(
          p.ownerId,
          repos.slice(0, Projects.MAX_STANDING_REPOS),
        );
  const readable = new Set(answer.readable);
  const standing = answer.standing;
  const role: Projects.ProjectRole | "none" =
    standing === "owner"
      ? "admin"
      : standing === "member"
        ? p.baseRole
        : standing === "owner-reader" ||
            (standing === "reader" && p.baseRole !== "none")
          ? "read"
          : "none";
  // A collaborator's own role here, when it's higher (GitHub's project collaborators).
  // An agent's is no more than its grant and token give it (organization_projects): none gives
  // nothing and read reads. Write is the most a grant gives here (there's no admin level), so it
  // leaves a named admin its role: the creator's (githost#133) or one an admin gave.
  const named =
    ctx.caller === undefined
      ? undefined
      : ProjectsSql.selectCollaboratorRole(ctx.sql, ctx.caller.id);
  const cap = answer.cap;
  const own =
    named === undefined || cap === null
      ? named
      : cap === "none"
        ? undefined
        : cap === "read" && Projects.ROLE_RANK[named] > Projects.ROLE_RANK.read
          ? cap
          : named;
  const best =
    own !== undefined && Projects.ROLE_RANK[own] > Projects.ROLE_RANK[role]
      ? own
      : role;
  if (p.public && Projects.ROLE_RANK[best] < Projects.ROLE_RANK.read)
    return { role: "read", readable };
  return { role: best, readable };
}

/** The distinct repositories of these items (drafts have none), for roleOf. */
function reposOf(items: readonly Projects.ItemVal[]): number[] {
  const ids = new Set<number>();
  for (const i of items)
    if (i.content.type === "Issue" || i.content.type === "PullRequest")
      ids.add(i.content.facts.repoId);
  return [...ids];
}

/** One item's repository, or none (a draft, or no such item), for roleOf. */
function reposOfItem(ctx: ProjectContext, itemId: number): number[] {
  const had = ProjectsSql.selectItem(ctx.sql, itemId);
  return had === undefined ? [] : reposOf([had]);
}

/**
 * The item as the caller may see it: an issue or pull request in a repository it doesn't read is
 * GitHub's REDACTED item, its content gone and its values with it ("You don't have permission to
 * see this item"): a Project's field on it (a status, a note) can say what the issue is, so a public
 * Project shows none of it to someone who doesn't read the repository (rev-auth, githost#133).
 */
function seen(readable: Readable, item: Projects.ItemVal): Projects.ItemVal {
  const c = item.content;
  if (c.type !== "Issue" && c.type !== "PullRequest") return item;
  if (readable.has(c.facts.repoId)) return item;
  return { ...item, content: { type: "Redacted" }, values: [] };
}

/** At least `need`, or 404 for one who can't read it and 403 for one who reads but can't do this. */
async function allowed(
  ctx: ProjectContext,
  need: Projects.ProjectRole,
  repos: readonly number[] = [],
): Promise<{
  project: Projects.ProjectVal;
  role: Projects.ProjectRole;
  readable: Readable;
}> {
  const project = projectOf(ctx);
  const { role, readable } = await roleOf(ctx, project, repos);
  if (role === "none") return notFound();
  if (Projects.ROLE_RANK[role] < Projects.ROLE_RANK[need])
    return forbidden(
      need === "admin"
        ? "Only the Project's admins may do this"
        : "You can read this Project but not change it",
    );
  if (need !== "read" && ctx.caller === undefined)
    return forbidden("Sign in to change a Project");
  return { project, role, readable };
}

/** The directory's counts, as the Project holds them now (after an item or a field comes or goes). */
async function recount(ctx: ProjectContext): Promise<void> {
  await ctx.ports.indexCounts(projectOf(ctx).id, {
    items: ProjectsSql.countOpenItems(ctx.sql),
    fields: ProjectsSql.countFields(ctx.sql),
  });
}

/**
 * The Project and its fields as they are now, beside a route's own answer: with `items`, the fields
 * carry the iterations those items name besides the kept ones (ProjectsSql.fieldsNaming).
 */
const framed = (
  ctx: ProjectContext,
  items: readonly Projects.ItemVal[] = [],
): Projects.Framed => ({
  project: projectOf(ctx),
  fields: fieldsWith(ctx.sql, items),
});

/**
 * The fields, with the iterations `items` name that their kept windows leave out, and those that
 * `filters` (the ones about to be compiled against them) name by title (ProjectsSql.fieldsTitled):
 * a saved filter can name an older iteration by its title.
 */
const fieldsWith = (
  sql: SqlStorage,
  items: readonly Projects.ItemVal[],
  filters: readonly (string | null)[] = [],
): Projects.FieldVal[] =>
  ProjectsSql.fieldsTitled(
    sql,
    ProjectsSql.fieldsNaming(sql, ProjectsSql.selectFields(sql), items),
    filters,
  );

const callerOf = (ctx: ProjectContext): Projects.ProjectPerson =>
  ctx.caller ?? forbidden("Sign in to change a Project");

/**
 * The path rule on a folder's Project: a write to its items is a write to the folder, judged by the
 * folder's repository on the person's paths (1). Nothing asked for a Project that's no folder's.
 */
async function mayWriteItems(
  ctx: ProjectContext,
  project: Projects.ProjectVal,
): Promise<void> {
  const folder = folderOf(project.folder);
  if (folder !== undefined)
    await ctx.ports.folderWrites(folder.repoId, project.id);
}

// ---- the Project ----

/** GitHub's default Status options, as a new Project has them (each Project's own ids: statusOptions). */
const STATUS_OPTIONS: readonly Omit<Projects.FieldOption, "id">[] = [
  {
    name: "Todo",
    color: "GREEN",
    description: "This item hasn't been started",
  },
  {
    name: "In Progress",
    color: "YELLOW",
    description: "This is actively being worked on",
  },
  {
    name: "Done",
    color: "PURPLE",
    description: "This has been completed",
  },
];

/** The fields every Project starts with, in GitHub's order. */
const BUILT_IN: readonly {
  readonly name: string;
  readonly dataType: Projects.FieldType;
}[] = [
  { name: "Title", dataType: "TITLE" },
  { name: "Assignees", dataType: "ASSIGNEES" },
  { name: "Status", dataType: "SINGLE_SELECT" },
  { name: "Labels", dataType: "LABELS" },
  { name: "Linked pull requests", dataType: "LINKED_PULL_REQUESTS" },
  { name: "Milestone", dataType: "MILESTONE" },
  { name: "Repository", dataType: "REPOSITORY" },
  { name: "Type", dataType: "ISSUE_TYPE" },
  { name: "Reviewers", dataType: "REVIEWERS" },
  { name: "Parent issue", dataType: "PARENT_ISSUE" },
  { name: "Sub-issues progress", dataType: "SUB_ISSUES_PROGRESS" },
];

/** POST /: the Project as its owner's Tenant made it, with GitHub's built-in fields. */
function create(
  sql: SqlStorage,
  c: Projects.ProjectCreate,
  now: number,
): Projects.ProjectVal {
  const made = ProjectsSql.insertProject(sql, c, now);
  ProjectsAudit.creatorAdmin(sql, made);
  for (const f of BUILT_IN)
    ProjectsSql.insertField(
      sql,
      {
        name: f.name,
        dataType: f.dataType,
        options:
          f.name === "Status"
            ? STATUS_OPTIONS.map((o) => ({ ...o, id: newId() }))
            : [],
        iteration: null,
      },
      now,
    );
  if (c.template !== null && c.template.views.length > 0)
    return fromTemplate(sql, made, c.template, c.creator, now);
  // GitHub's first view: "View 1", a table.
  ProjectsSql.insertView(
    sql,
    {
      ...viewDefaults(ProjectsSql.selectFields(sql), "table"),
      name: "View 1",
      filter: null,
      sortBy: [],
      groupBy: [],
      creator: c.creator,
    },
    now,
  );
  return c.template === null
    ? made
    : fromTemplate(sql, made, c.template, c.creator, now);
}

/**
 * A copy made from its template (copyProjectV2), after the built-in fields: the description and
 * README, Status's options (their ids kept, so workflows and views naming them still do), the custom
 * fields, the views and workflows with the source's field ids made this Project's, and the drafts
 * with their values. Each checked as a write here would be; a template that doesn't hold is a 422,
 * and the Tenant lets the number go.
 */
function fromTemplate(
  sql: SqlStorage,
  made: Projects.ProjectVal,
  t: Projects.ProjectTemplate,
  creator: Projects.ProjectPerson,
  now: number,
): Projects.ProjectVal {
  const project: Projects.ProjectVal = {
    ...made,
    shortDescription: t.shortDescription,
    readme: t.readme,
  };
  ProjectsSql.updateProject(sql, project, now);
  const statusId = ProjectsSql.fieldNamed(sql, "Status");
  if (t.status !== null && statusId !== undefined)
    ProjectsSql.setOptions(sql, statusId, keptOptions(t.status));
  // The source's field ids to this Project's: built-ins by name, each custom one as it's made.
  const ids = new Map<number, number>();
  const builtIn = new Map(
    ProjectsSql.selectFields(sql).map((f) => [f.name, f.fieldId]),
  );
  if (t.fields.length + builtIn.size > Projects.MAX_FIELDS)
    invalid(`a Project has at most ${String(Projects.MAX_FIELDS)} fields`);
  for (const f of t.fields) {
    const name = checkName(f.name);
    if (
      builtIn.has(name) ||
      [...ids.values()].some(
        (id) =>
          ProjectsSql.selectField(sql, id)?.name.toLowerCase() ===
          name.toLowerCase(),
      )
    )
      invalid(`a field named ${name} is given twice`);
    ids.set(
      f.fieldId,
      ProjectsSql.insertField(
        sql,
        {
          name,
          dataType: f.dataType,
          options: f.dataType === "SINGLE_SELECT" ? keptOptions(f.options) : [],
          iteration:
            f.dataType === "ITERATION" && f.iteration !== null
              ? iterationOf(f.iteration, givenIds(f.iteration))
              : null,
        },
        now,
      ),
    );
  }
  for (const b of t.builtIn) {
    const here = builtIn.get(b.name);
    if (here !== undefined) ids.set(b.fieldId, here);
  }
  const fields = ProjectsSql.selectFields(sql);
  const to = (id: number): number =>
    ids.get(id) ?? invalid(`field ${String(id)} isn't in the template`);
  if (t.views.length > Projects.MAX_VIEWS)
    invalid(`a Project has at most ${String(Projects.MAX_VIEWS)} views`);
  for (const v of t.views) {
    const view = checkView(fields, {
      viewId: 0,
      number: 0,
      position: 0,
      createdAt: now,
      updatedAt: now,
      name: checkViewName(v.name),
      layout: v.layout,
      filter: checkFilter(v.filter),
      visibleFields: v.visibleFields.map(to),
      sortBy: v.sortBy.map((x) => ({ ...x, fieldId: to(x.fieldId) })),
      groupBy: v.groupBy.map(to),
      verticalGroupBy: v.verticalGroupBy.map(to),
      sliceBy: v.sliceBy === null ? null : to(v.sliceBy),
      fieldSums: { ...v.fieldSums, fields: v.fieldSums.fields.map(to) },
      roadmap: {
        ...v.roadmap,
        startField:
          v.roadmap.startField === null ? null : to(v.roadmap.startField),
        targetField:
          v.roadmap.targetField === null ? null : to(v.roadmap.targetField),
        markers: v.roadmap.markers.map((m) =>
          m.kind === "milestone" ? m : { ...m, fieldId: to(m.fieldId) },
        ),
      },
      columns: v.columns,
      creator,
    });
    ProjectsSql.insertView(sql, view, now);
  }
  const status =
    statusId === undefined
      ? []
      : (ProjectsSql.selectField(sql, statusId)?.options ?? []);
  for (const w of t.workflows)
    ProjectsSql.setWorkflow(
      sql,
      w.kind,
      w.enabled,
      status.some((o) => o.id === w.optionId) ? w.optionId : null,
      now,
    );
  if (t.autoArchive !== null)
    ProjectsSql.setAutoArchive(sql, t.autoArchive, now);
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  for (const d of t.drafts.slice(0, Projects.MAX_COPIED_DRAFTS)) {
    const itemId = ProjectsSql.insertItem(
      sql,
      ProjectsSql.takeItemId(sql),
      {
        type: "DraftIssue",
        draft: {
          title: checkTitle(d.title),
          body: checkBody(d.body),
          assignees: [],
        },
      },
      creator,
      now,
    );
    for (const x of d.values) {
      if (x.value === null) continue;
      const field =
        byId.get(to(x.fieldId)) ?? invalid("a draft's value names no field");
      ProjectsSql.setValue(
        sql,
        itemId,
        field.fieldId,
        storedOf(sql, field, x.value),
        now,
      );
    }
  }
  return project;
}

/** A copy's options, their ids kept: GitHub's checks, with the given ids as the ones it had. */
const keptOptions = (
  given: readonly Projects.OptionSave[],
): Projects.FieldOption[] =>
  optionsOf(
    given,
    given.flatMap((o) =>
      o.id === null
        ? []
        : [
            {
              id: o.id,
              name: o.name,
              color: o.color,
              description: o.description,
            },
          ],
    ),
  );

/** A copy's iterations, their ids kept: each id it gives is one it had. */
const givenIds = (given: Projects.IterationSave): ((id: string) => boolean) => {
  const ids = new Set(given.iterations.map((it) => it.id));
  return (id) => ids.has(id);
};

/** GET /template: what a copy of this Project takes (copyProjectV2), its drafts when asked. A reader's. */
async function template(
  ctx: ProjectContext,
  includeDrafts: boolean,
): Promise<Projects.ProjectTemplate> {
  const { project } = await allowed(ctx, "read");
  return templateOf(ctx, project, includeDrafts);
}

function templateOf(
  ctx: ProjectContext,
  project: Projects.ProjectVal,
  includeDrafts: boolean,
): Projects.ProjectTemplate {
  const drafts = includeDrafts
    ? ProjectsSql.selectDrafts(ctx.sql, Projects.MAX_COPIED_DRAFTS)
    : [];
  // The drafts' values are copied too, so an iteration one names goes with its field's window.
  const fields = fieldsWith(ctx.sql, drafts);
  const status = fields.find(
    (f) => f.name === "Status" && f.dataType === "SINGLE_SELECT",
  );
  // Status is a single select, but built in: GitHub's built-ins are matched by name, never made.
  const builtInNames = new Set(BUILT_IN.map((b) => b.name));
  const custom = fields.filter(
    (f) => CUSTOM.has(f.dataType) && !builtInNames.has(f.name),
  );
  const customIds = new Set(custom.map((f) => f.fieldId));
  const saves = (os: readonly Projects.FieldOption[]): Projects.OptionSave[] =>
    os.map((o) => ({
      id: o.id,
      name: o.name,
      color: o.color,
      description: o.description,
    }));
  const changed = ProjectsSql.selectWorkflows(ctx.sql);
  const archive = ProjectsSql.selectAutoArchive(ctx.sql);
  return {
    shortDescription: project.shortDescription,
    readme: project.readme,
    status: status === undefined ? null : saves(status.options),
    builtIn: fields
      .filter((f) => builtInNames.has(f.name))
      .map((f) => ({ fieldId: f.fieldId, name: f.name })),
    fields: custom.map((f) => ({
      fieldId: f.fieldId,
      name: f.name,
      dataType:
        f.dataType === "TEXT" ||
        f.dataType === "NUMBER" ||
        f.dataType === "DATE" ||
        f.dataType === "SINGLE_SELECT" ||
        f.dataType === "ITERATION"
          ? f.dataType
          : "TEXT",
      options: saves(f.options),
      iteration:
        f.iteration === null
          ? null
          : {
              // Only the kept window (and what the copied drafts name): older iterations stay here.
              startDate:
                f.iteration.iterations[0]?.startDate ??
                new Date(ctx.now).toISOString().slice(0, 10),
              duration: f.iteration.duration,
              iterations: f.iteration.iterations,
            },
    })),
    views: ProjectsSql.selectViews(ctx.sql).map((v) => ({
      name: v.name,
      layout: v.layout,
      filter: v.filter,
      visibleFields: v.visibleFields,
      sortBy: v.sortBy,
      groupBy: v.groupBy,
      verticalGroupBy: v.verticalGroupBy,
      sliceBy: v.sliceBy,
      fieldSums: v.fieldSums,
      roadmap: v.roadmap,
      columns: v.columns,
    })),
    workflows: [...changed].map(([kind, w]) => ({
      kind,
      enabled: w.enabled,
      optionId: w.optionId,
    })),
    autoArchive:
      archive === undefined
        ? null
        : { enabled: archive.enabled, filter: archive.filter },
    drafts: includeDrafts
      ? drafts.map((d) => ({
          title: d.content.type === "DraftIssue" ? d.content.draft.title : "",
          body: d.content.type === "DraftIssue" ? d.content.draft.body : "",
          values: d.values.flatMap((v): Projects.ValueSet[] =>
            !customIds.has(v.fieldId) && v.fieldId !== status?.fieldId
              ? []
              : [
                  {
                    fieldId: v.fieldId,
                    value:
                      v.kind === "text"
                        ? { text: v.text }
                        : v.kind === "number"
                          ? { number: v.number }
                          : v.kind === "date"
                            ? { date: v.date }
                            : v.kind === "option"
                              ? { optionId: v.optionId }
                              : { iterationId: v.iterationId },
                  },
                ],
          ),
        }))
      : [],
  };
}

/**
 * copyProjectV2: a reader's here, then the new owner's Tenant numbers and makes the copy as the
 * caller, who must be able to make a Project there. Subrequests: the Tenant (1), the new owner's
 * Tenant (1).
 */
async function copy(
  ctx: ProjectContext,
  c: Projects.ProjectCopy,
): Promise<Projects.ProjectVal> {
  const { project } = await allowed(ctx, "read");
  return ctx.ports.makeProject(c.ownerId, {
    title: checkTitle(c.title),
    ownerLogin: c.ownerLogin,
    template: templateOf(ctx, project, c.includeDrafts),
  });
}

async function view(ctx: ProjectContext): Promise<Projects.ProjectView> {
  const { project, role } = await allowed(ctx, "read");
  return {
    project,
    role,
    items: ProjectsSql.countOpenItems(ctx.sql),
    fields: ProjectsSql.countFields(ctx.sql),
    fieldVals: ProjectsSql.selectFields(ctx.sql),
  };
}

function checkTitle(title: string): string {
  const t = title.trim();
  if (t === "") invalid("title can't be blank");
  if (t.length > Projects.MAX_TITLE)
    invalid(`title is longer than ${String(Projects.MAX_TITLE)} characters`);
  return t;
}

/** updateProjectV2: an admin's; closing or opening, a writer's too, as GitHub lets. */
async function patch(
  ctx: ProjectContext,
  p: Projects.ProjectPatch,
): Promise<Projects.ProjectVal> {
  const onlyState =
    p.title === null &&
    p.shortDescription === null &&
    p.readme === null &&
    p.public === null &&
    p.template === null;
  const { project } = await allowed(ctx, onlyState ? "write" : "admin");
  const lines = (t: string | null): string => (t ?? "").replace(/\r\n?/g, "\n");
  if (
    p.readme !== null &&
    p.readmeWas !== null &&
    lines(p.readmeWas) !== lines(project.readme) &&
    lines(p.readme) !== lines(project.readme)
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the README changed since it was read",
    });
  const next: Projects.ProjectVal = {
    ...project,
    title: p.title === null ? project.title : checkTitle(p.title),
    shortDescription:
      p.shortDescription === null
        ? project.shortDescription
        : p.shortDescription,
    readme: p.readme === null ? project.readme : p.readme,
    public: p.public ?? project.public,
    template:
      p.template === null
        ? project.template
        : p.template && project.ownerType !== "Organization"
          ? invalid("Only an organization's Projects can be templates")
          : p.template,
    closedAt:
      p.closed === null
        ? project.closedAt
        : p.closed
          ? (project.closedAt ?? ctx.now)
          : null,
    updatedAt: ctx.now,
  };
  ProjectsSql.updateProject(ctx.sql, next, ctx.now);
  await ctx.ports.indexSet(next);
  return next;
}

/**
 * deleteProjectV2: an admin's. A folder's Project lets go of its folder first, judged by the folder's
 * repository on the person's paths as any unlinking is; then the index forgets it, and the caller
 * empties the object. The answer is the Project as it was, counted (GitHub's payload).
 */
async function remove(ctx: ProjectContext): Promise<Projects.ProjectView> {
  const { project, role } = await allowed(ctx, "admin");
  const was: Projects.ProjectView = {
    project,
    role,
    items: ProjectsSql.countOpenItems(ctx.sql),
    fields: ProjectsSql.countFields(ctx.sql),
    fieldVals: ProjectsSql.selectFields(ctx.sql),
  };
  const folder = folderOf(project.folder);
  if (folder !== undefined)
    // A repository that's gone has no folder left to guard.
    await ctx.ports
      .unfolder(folder.repoId, project.id)
      .catch((error: unknown) => {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      });
  await ctx.ports.indexRelease(project.id);
  return was;
}

/** link/unlinkProjectV2ToRepository: an admin's, for a repository the caller reads. */
async function link(
  ctx: ProjectContext,
  repoId: number,
  linked: boolean,
): Promise<void> {
  const { project } = await allowed(ctx, "admin");
  // GitHub's rule: linking takes write on the repository too, so a Project admin can't attach one
  // it only reads (rev-auth, githost#133). Unlinking is the Project's own act.
  if (linked) {
    const permission = await ctx.ports.repoPermission(repoId);
    if (
      permission === null ||
      Projects.REPO_RANK[permission] < Projects.REPO_RANK.write
    )
      forbidden("Linking a repository takes write on it");
  }
  await ctx.ports.indexLink(project.id, repoId, linked);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
}

// ---- fields ----

async function fields(ctx: ProjectContext): Promise<Projects.Framed> {
  await allowed(ctx, "read");
  return framed(ctx);
}

async function field(
  ctx: ProjectContext,
  fieldId: number,
): Promise<Projects.FramedField> {
  await allowed(ctx, "read");
  return {
    ...framed(ctx),
    field: ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound(),
  };
}

/** GET /fields/:id/use, a writer's: the field, and how many items would lose a value with it. */
async function fieldUse(
  ctx: ProjectContext,
  fieldId: number,
): Promise<Projects.FramedFieldUse> {
  await allowed(ctx, "write");
  return {
    ...withField(ctx, fieldId),
    ...ProjectsSql.fieldUse(ctx.sql, fieldId),
  };
}

/** A new id for an option or an iteration: 8 hex digits, as GitHub's. */
const newId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A calendar date, `YYYY-MM-DD`, or 422. A date-time (gh sends one) is read for its date. */
function checkDate(raw: string, what: string): string {
  const d =
    raw.length > 10 && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? raw.slice(0, 10) : raw;
  const m = DATE.exec(d);
  const ok =
    m !== null && new Date(d + "T00:00:00Z").toISOString().slice(0, 10) === d;
  if (!ok) invalid(`${what} must be a date, YYYY-MM-DD`);
  return d;
}

function checkName(name: string): string {
  const n = name.trim();
  if (n === "") invalid("name can't be blank");
  if (n.length > 100) invalid("name is longer than 100 characters");
  return n;
}

/** A single select's options as given: ids kept where named and known, new ones made; names unique. */
function optionsOf(
  given: readonly Projects.OptionSave[],
  had: readonly Projects.FieldOption[],
): Projects.FieldOption[] {
  if (given.length === 0) invalid("a single select field needs an option");
  if (given.length > Projects.MAX_OPTIONS)
    invalid(`a field has at most ${String(Projects.MAX_OPTIONS)} options`);
  const seen = new Set<string>();
  return given.map((o) => {
    const name = checkName(o.name);
    if (seen.has(name.toLowerCase())) invalid(`option ${name} is given twice`);
    seen.add(name.toLowerCase());
    const kept = o.id === null ? undefined : had.find((h) => h.id === o.id)?.id;
    return {
      id: kept ?? newId(),
      name,
      color: o.color,
      description: o.description,
    };
  });
}

/**
 * An iteration field's settings as given: GitHub's, with iterations made where none are given. A
 * given id is kept when `had` says the field holds it (any of its iterations, not only the kept ones).
 */
function iterationOf(
  given: Projects.IterationSave,
  had: (id: string) => boolean,
): Projects.IterationConfig {
  const start = checkDate(given.startDate, "start date");
  if (
    !Number.isSafeInteger(given.duration) ||
    given.duration < 1 ||
    given.duration > 98
  )
    invalid("duration must be 1 to 98 days");
  const startDay = ((new Date(start + "T00:00:00Z").getUTCDay() + 6) % 7) + 1;
  const iterations =
    given.iterations.length > 0
      ? given.iterations.map((it) => {
          if (!Number.isSafeInteger(it.duration) || it.duration < 1)
            invalid("an iteration's duration must be a number of days");
          const kept = it.id !== null && had(it.id) ? it.id : undefined;
          // As the field's own: an iteration active today then started within the last 98 days,
          // which is how the kept window finds every active one (projects-sql.ts keptIterationsOf).
          // One stored before the cap keeps its length, so a field holding one can still be saved.
          if (it.duration > 98 && kept === undefined)
            invalid("an iteration's duration must be at most 98 days");
          return {
            id: kept ?? newId(),
            title: checkName(it.title),
            startDate: checkDate(it.startDate, "an iteration's start date"),
            duration: it.duration,
          };
        })
      : // GitHub starts a new field with three iterations from its start date.
        [0, 1, 2].map((i) => ({
          id: newId(),
          title: "Iteration " + String(i + 1),
          startDate: new Date(
            Date.parse(start + "T00:00:00Z") + i * given.duration * 86_400_000,
          )
            .toISOString()
            .slice(0, 10),
          duration: given.duration,
        }));
  return { startDay, duration: given.duration, iterations };
}

type WithField = Projects.FramedField;
type WithItem = Projects.FramedItem;

const withField = (ctx: ProjectContext, fieldId: number): WithField => ({
  ...framed(ctx),
  field: ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound(),
});

function withItem(
  ctx: ProjectContext,
  itemId: number,
  readable: Readable,
): WithItem {
  const item = seen(
    readable,
    ProjectsSql.selectItem(ctx.sql, itemId) ?? notFound(),
  );
  return { ...framed(ctx, [item]), item };
}

async function createField(
  ctx: ProjectContext,
  f: Projects.FieldCreate,
): Promise<WithField> {
  await allowed(ctx, "write");
  const name = checkName(f.name);
  if (ProjectsSql.fieldNamed(ctx.sql, name) !== undefined)
    invalid(`a field named ${name} is here already`);
  if (ProjectsSql.countFields(ctx.sql) >= Projects.MAX_FIELDS)
    invalid(`a Project has at most ${String(Projects.MAX_FIELDS)} fields`);
  if (f.dataType === "ITERATION" && f.iteration === null)
    invalid("an iteration field needs its configuration");
  const fieldId = ProjectsSql.insertField(
    ctx.sql,
    {
      name,
      dataType: f.dataType,
      options: f.dataType === "SINGLE_SELECT" ? optionsOf(f.options, []) : [],
      iteration:
        f.dataType === "ITERATION" && f.iteration !== null
          ? iterationOf(f.iteration, () => false)
          : null,
    },
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return withField(ctx, fieldId);
}

/**
 * Before Status's options change: a workflow nobody has changed finds its option by GitHub's name
 * for it ("Done"), so one whose option is being renamed keeps it by id from here.
 */
function keepWorkflows(
  ctx: ProjectContext,
  next: readonly Projects.FieldOption[],
): void {
  for (const w of workflowsOf(ctx)) {
    const named = Projects.WORKFLOWS.find((x) => x.kind === w.kind)?.status;
    const option = next.find((o) => o.id === w.optionId);
    if (w.updatedAt === null && option !== undefined && option.name !== named)
      ProjectsSql.setWorkflow(ctx.sql, w.kind, w.enabled, option.id, ctx.now);
  }
}

const CUSTOM = new Set<Projects.FieldType>(Projects.CUSTOM_TYPES);

async function patchField(
  ctx: ProjectContext,
  fieldId: number,
  p: Projects.FieldPatch,
): Promise<WithField> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound();
  if (!CUSTOM.has(had.dataType))
    invalid(`${had.name} is built in: it can't be changed`);
  if (p.expectUpdatedAt !== null && p.expectUpdatedAt !== had.updatedAt)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the field changed since it was read",
    });
  if (p.name !== null) {
    const name = checkName(p.name);
    // Workflows, closing an issue and an issue's page all find Status by its name.
    if (had.name === "Status" && name !== "Status")
      invalid("Status is built in: it can't be renamed");
    const taken = ProjectsSql.fieldNamed(ctx.sql, name);
    if (taken !== undefined && taken !== fieldId)
      invalid(`a field named ${name} is here already`);
    ProjectsSql.renameField(ctx.sql, fieldId, name, ctx.now);
  }
  if (p.options !== null) {
    if (had.dataType !== "SINGLE_SELECT")
      invalid(`${had.name} isn't a single select`);
    const options = optionsOf(p.options, had.options);
    if (had.name === "Status") keepWorkflows(ctx, options);
    ProjectsSql.setOptions(ctx.sql, fieldId, options);
  }
  if (p.iteration !== null) {
    if (had.dataType !== "ITERATION")
      invalid(`${had.name} isn't an iteration field`);
    // The client edits what it saw: the kept window. Ids are matched against every iteration the
    // field holds, and setIterations keeps those outside the window that the patch doesn't name.
    const kept = new Set(had.iteration?.iterations.map((i) => i.id));
    ProjectsSql.setIterations(
      ctx.sql,
      fieldId,
      iterationOf(
        p.iteration,
        (id) => kept.has(id) || ProjectsSql.hasIteration(ctx.sql, fieldId, id),
      ),
    );
  }
  ProjectsSql.touchField(ctx.sql, fieldId, ctx.now);
  return withField(ctx, fieldId);
}

/**
 * One option's name, color and description. Never the whole list: an option someone added meanwhile,
 * and the values items have of it, would go with a list that doesn't name it.
 */
async function patchOption(
  ctx: ProjectContext,
  fieldId: number,
  o: Projects.OptionPatch,
): Promise<WithField> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound();
  if (had.dataType !== "SINGLE_SELECT")
    invalid(`${had.name} isn't a single select`);
  if (!had.options.some((h) => h.id === o.id)) notFound();
  ProjectsSql.setOptions(
    ctx.sql,
    fieldId,
    optionsOf(
      had.options.map((h) => (h.id === o.id ? o : h)),
      had.options,
    ),
  );
  ProjectsSql.touchField(ctx.sql, fieldId, ctx.now);
  return withField(ctx, fieldId);
}

async function deleteField(
  ctx: ProjectContext,
  fieldId: number,
): Promise<WithField> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound();
  if (!CUSTOM.has(had.dataType) || had.name === "Status")
    invalid(`${had.name} is built in: it can't be deleted`);
  ProjectsSql.deleteField(ctx.sql, fieldId);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return { ...framed(ctx), field: had };
}

// ---- items ----

const cursorOf = Projects.itemCursor;

function parseCursor(raw: string): {
  readonly position: number;
  readonly itemId: number;
} {
  let s: string;
  try {
    s = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return invalid("after isn't a cursor this list gave");
  }
  const m = /^(-?[\d.e+-]+):(\d+)$/.exec(s);
  const position = Number(m?.[1]);
  const itemId = Number(m?.[2]);
  if (m === null || !Number.isFinite(position) || !Number.isSafeInteger(itemId))
    return invalid("after isn't a cursor this list gave");
  return { position, itemId };
}

async function items(
  ctx: ProjectContext,
  q: Projects.ItemsQuery,
): Promise<Projects.FramedItems> {
  const first = Math.min(Math.max(q.first, 0), Projects.MAX_PAGE);
  const page = ProjectsSql.selectItems(ctx.sql, {
    archived: q.archived,
    first,
    after: q.after === undefined ? undefined : parseCursor(q.after),
  });
  const kept = q.texts ? Projects.withinTextRepos(page.items) : page.items;
  const more = page.more || kept.length < page.items.length;
  const { readable } = await allowed(ctx, "read", reposOf(kept));
  const last = kept.at(-1);
  const rows = kept.map((i) => seen(readable, i));
  return {
    ...framed(ctx, rows),
    page: {
      rows,
      total: page.total,
      after: more && last !== undefined ? cursorOf(last) : null,
    },
  };
}

/** A repository that answered it isn't the caller's to read: its texts are left out, not an error. */
const unreadable = (e: unknown): boolean =>
  e instanceof HttpError &&
  (e.status === 404 || (e.status === 403 && e.type === "forbidden"));

/**
 * What these items' issues and pull requests say now: the Project keeps no copy, so each repository is
 * asked, as the caller, for its own in one call, MAX_TEXT_REPOS at most. A draft's text is its item's.
 */
async function texts(
  ctx: ProjectContext,
  itemIds: readonly number[],
): Promise<Projects.ItemTexts> {
  await allowed(ctx, "read");
  const byRepo = new Map<number, Map<number, number>>();
  for (const r of ProjectsSql.selectContentRefs(ctx.sql, itemIds)) {
    const numbers = byRepo.get(r.repoId) ?? new Map<number, number>();
    numbers.set(r.number, r.itemId);
    byRepo.set(r.repoId, numbers);
  }
  if (byRepo.size > Projects.MAX_TEXT_REPOS)
    return invalid(
      `at most ${String(Projects.MAX_TEXT_REPOS)} repositories' items at once`,
    );
  const read = await Promise.all(
    [...byRepo].map(async ([repoId, numbers]) => {
      try {
        return (await ctx.ports.texts(repoId, [...numbers.keys()])).flatMap(
          (t) => {
            const itemId = numbers.get(t.number);
            return itemId === undefined ? [] : [{ itemId, body: t.body }];
          },
        );
      } catch (e) {
        if (unreadable(e)) return [];
        throw e;
      }
    }),
  );
  return { texts: read.flat() };
}

/**
 * Which of one repository's issues and pull requests are items here (archived ones too): only for a
 * caller who reads both the Project and the repository, since the answer says what its issues are on.
 */
async function contains(
  ctx: ProjectContext,
  q: { readonly repoId: number; readonly numbers: readonly number[] },
): Promise<Projects.Contains> {
  const { readable } = await allowed(ctx, "read", [q.repoId]);
  if (!readable.has(q.repoId) || q.numbers.length === 0) return { numbers: [] };
  return {
    numbers: ProjectsSql.selectContained(ctx.sql, q.repoId, q.numbers),
  };
}

/** The cursor of an archived item: when it was archived, then its id. */
const archivedCursorOf = (i: Projects.ItemVal): string =>
  cursorOf({ ...i, position: i.archivedAt ?? 0 });

/**
 * GET /archive: the archived items, the latest archived first, for anyone who reads the Project. A
 * search asks which repositories the caller reads first, so it matches only what they can; without
 * one, only the page's own are asked about (≤ MAX_PAGE), however many the archive holds.
 */
async function archive(
  ctx: ProjectContext,
  q: Projects.ArchiveQuery,
): Promise<Projects.FramedArchive> {
  const read = (readable: readonly number[]) =>
    ProjectsSql.selectArchived(ctx.sql, {
      words: q.words,
      readable,
      first: Math.min(Math.max(q.first, 0), Projects.MAX_PAGE),
      after: q.after === undefined ? undefined : parseCursor(q.after),
    });
  const whole = q.words.length === 0 ? read([]) : undefined;
  const { role, readable } = await allowed(
    ctx,
    "read",
    whole === undefined
      ? ProjectsSql.selectArchivedRepos(ctx.sql)
      : reposOf(whole.items),
  );
  const page = whole ?? read([...readable]);
  const last = page.items.at(-1);
  const rows = page.items.map((i) => seen(readable, i));
  return {
    ...framed(ctx, rows),
    role,
    page: {
      rows,
      total: page.total,
      after: page.more && last !== undefined ? archivedCursorOf(last) : null,
    },
  };
}

/**
 * POST /archive: items archived, or brought back, in one write. One that's gone, or is already as
 * asked, is left as it is and out of the answer, so what it says changed did.
 */
async function setArchived(
  ctx: ProjectContext,
  p: Projects.ArchiveSet,
): Promise<Projects.FramedArchived> {
  const { project, readable } = await allowed(
    ctx,
    "write",
    reposOf(ProjectsSql.selectItemsById(ctx.sql, p.items)),
  );
  await mayWriteItems(ctx, project);
  // Read again after the waits: another write may have come between.
  const ids: number[] = [];
  for (const had of ProjectsSql.selectItemsById(ctx.sql, p.items)) {
    if ((had.archivedAt !== null) === p.archived) continue;
    archiveByHand(ctx, had, p.archived);
    ids.push(had.itemId);
  }
  if (ids.length > 0) {
    ProjectsSql.touchProject(ctx.sql, ctx.now);
    await recount(ctx);
  }
  const items = ProjectsSql.selectItemsById(ctx.sql, ids).map((i) =>
    seen(readable, i),
  );
  return { ...framed(ctx, items), items };
}

async function item(ctx: ProjectContext, itemId: number): Promise<WithItem> {
  const { readable } = await allowed(ctx, "read", reposOfItem(ctx, itemId));
  return withItem(ctx, itemId, readable);
}

/** An issue's or pull request's facts, from its Repo's answer and the directory's logins. */
async function factsOf(
  ctx: ProjectContext,
  add: Projects.ItemAdd,
  issue: Issues.Val,
  extras: Projects.ContentExtras,
): Promise<Projects.ContentFacts> {
  const ids = [
    ...issue.assignees,
    ...(issue.author.accountId > 0 ? [issue.author.accountId] : []),
    ...extras.reviewers.map((r) => r.accountId),
  ];
  const people = ids.length === 0 ? [] : await ctx.ports.people(ids);
  return factsNamed(add, issue, extras, new Map(people.map((p) => [p.id, p])));
}

/** The facts an item copies, its people named from `named` (factsOf's, or a batch's one read). */
function factsNamed(
  add: Projects.ItemAdd,
  issue: Issues.Val,
  extras: Projects.ContentExtras,
  named: ReadonlyMap<number, Projects.ProjectPerson>,
): Projects.ContentFacts {
  return {
    repoId: add.repoId,
    owner: add.owner,
    repo: add.repo,
    number: issue.number,
    isPull: issue.isPull,
    title: issue.title,
    state: issue.state,
    stateReason: issue.stateReason,
    merged: issue.mergedAt !== null,
    type: issue.type?.name ?? null,
    author: named.get(issue.author.accountId) ?? null,
    assignees: issue.assignees.flatMap((id) => {
      const p = named.get(id);
      return p === undefined ? [] : [p];
    }),
    labels: issue.labels.map((l) => ({
      name: l.name,
      color: l.color,
      description: l.description,
    })),
    milestone:
      issue.milestone === null
        ? null
        : {
            number: issue.milestone.number,
            title: issue.milestone.title,
            description: issue.milestone.description,
            dueOn: issue.milestone.dueOn,
            state: issue.milestone.state,
          },
    parent: issue.parent,
    parentTitle: extras.parentTitle,
    draft: extras.draft,
    linkedPulls: extras.linkedPulls,
    reviewers: extras.reviewers.flatMap((r) => {
      const person = named.get(r.accountId);
      return person === undefined ? [] : [{ person, word: r.word }];
    }),
    subIssues: issue.subIssues,
    ...(issue.dependencies.blockedBy > 0 ? { blocked: true } : {}),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: issue.closedAt,
  };
}

function roomForItem(sql: SqlStorage): void {
  if (ProjectsSql.countItems(sql) >= Projects.MAX_ITEMS)
    invalid(`a Project holds at most ${String(Projects.MAX_ITEMS)} items`);
}

/**
 * addProjectV2ItemById: an issue or pull request the caller reads, its facts read once from its Repo,
 * which records the membership in the same call. Already an item here, it's that item, as GitHub
 * answers. Its Repo refuses an issue file (422) until the cutover.
 */
async function addItem(
  ctx: ProjectContext,
  add: Projects.ItemAdd,
): Promise<WithItem> {
  const { project } = await allowed(ctx, "write");
  const creator = callerOf(ctx);
  const had = ProjectsSql.itemOfContent(ctx.sql, add.repoId, add.number);
  // The caller reads it: its Repo answered for the caller (the issue read, or the join).
  const reads: Readable = new Set([add.repoId]);
  if (had !== undefined) {
    await ctx.ports.issue(add.repoId, add.number);
    return withItem(ctx, had, reads);
  }
  roomForItem(ctx.sql);
  // Its id first, so its Repo records which item it is.
  const itemId = ProjectsSql.takeItemId(ctx.sql);
  const { issue, extras } = await ctx.ports.join(add.repoId, add.number, {
    projectId: project.id,
    itemId,
  });
  const facts = await factsOf(ctx, add, issue, extras);
  // Added by another call meanwhile: that one's the item (its Repo learns its id at the next facts).
  const raced = ProjectsSql.itemOfContent(ctx.sql, add.repoId, add.number);
  if (raced !== undefined) return withItem(ctx, raced, reads);
  ProjectsSql.insertItem(
    ctx.sql,
    itemId,
    { type: issue.isPull ? "PullRequest" : "Issue", facts },
    creator,
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  if (runWorkflow(ctx, itemId, "item_added"))
    await tellStatus(ctx, facts, itemId);
  return withItem(ctx, itemId, reads);
}

/**
 * GitHub's Add item from repository: up to MAX_BATCH_ADD of one repository's issues and pull
 * requests the caller reads, each added as Add item adds one, and each taking `values` (a view's
 * column or group). One already here stays as it is; one that isn't there, or the caller can't read,
 * is left out, the two together. A value that doesn't fit its field, or more items than the Project
 * holds, refuses the whole batch before anything is written. Subrequests, whatever the batch: the
 * Tenant (1), the Repo once (1), the directory's logins (1), its counts (1).
 */
async function addItems(
  ctx: ProjectContext,
  add: Projects.ItemsAdd,
): Promise<Projects.FramedItemsAdded> {
  const { project } = await allowed(ctx, "write");
  const creator = callerOf(ctx);
  const numbers = [...new Set(add.numbers)];
  const fieldsById = new Map(
    ProjectsSql.selectFields(ctx.sql).map((f) => [f.fieldId, f]),
  );
  // Each value read before anything is written: one that doesn't fit refuses them all.
  const values = add.values.flatMap((v) => {
    if (v.value === null) return [];
    const field =
      fieldsById.get(v.fieldId) ??
      invalid(`no field ${String(v.fieldId)} here`);
    return [
      { fieldId: field.fieldId, stored: storedOf(ctx.sql, field, v.value) },
    ];
  });
  const had = ProjectsSql.itemsOfContent(ctx.sql, add.repoId, numbers);
  const fresh = numbers.filter((n) => !had.has(n));
  if (ProjectsSql.countItems(ctx.sql) + fresh.length > Projects.MAX_ITEMS)
    invalid(`a Project holds at most ${String(Projects.MAX_ITEMS)} items`);
  // The Status each new one will have, so its Repo records it as it joins: what `values` gives, else
  // what the Item added workflow sets.
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  const added = workflowsOf(ctx).find((w) => w.kind === "item_added");
  const chosen =
    values.find((v) => v.fieldId === statusId)?.stored ??
    (added?.enabled === true && added.optionId !== null
      ? { kind: "option" as const, text: added.optionId }
      : undefined);
  const option =
    statusId === undefined || chosen?.kind !== "option"
      ? undefined
      : fieldsById.get(statusId)?.options.find((o) => o.id === chosen.text);
  const status: Projects.ItemStatus =
    option === undefined ? null : { optionId: option.id, name: option.name };
  // One already here is asked too, as the item and Status it is, so its Repo says whether the
  // caller reads it: only then is it said to be here.
  const ids = ProjectsSql.takeItemIds(ctx.sql, fresh.length);
  const idOf = new Map(fresh.map((n, i) => [n, ids[i] ?? 0]));
  const asked = numbers.map((number) => {
    const itemId = had.get(number);
    return itemId === undefined
      ? { number, itemId: idOf.get(number) ?? 0, status }
      : { number, itemId, status: statusOf(ctx, itemId) };
  });
  const got = await ctx.ports.joinMany(add.repoId, {
    projectId: project.id,
    items: asked,
  });
  const joining = got.joined.filter((j) => !had.has(j.issue.number));
  const accountIds = joining.flatMap((j) => [
    ...j.issue.assignees,
    ...(j.issue.author.accountId > 0 ? [j.issue.author.accountId] : []),
  ]);
  const people =
    accountIds.length === 0 ? [] : await ctx.ports.people(accountIds);
  const named = new Map(people.map((p) => [p.id, p]));
  const made: number[] = [];
  const already = new Set(
    got.joined
      .filter((j) => had.has(j.issue.number))
      .map((j) => j.issue.number),
  );
  // Added by another call meanwhile (the Repo and the directory were asked since): that one's the item,
  // and its Repo learns its id at the next facts.
  const meanwhile = ProjectsSql.itemsOfContent(
    ctx.sql,
    add.repoId,
    joining.map((j) => j.issue.number),
  );
  for (const j of joining) {
    const facts = factsNamed(
      { ...add, number: j.issue.number },
      j.issue,
      j.extras,
      named,
    );
    if (meanwhile.has(j.issue.number)) {
      already.add(j.issue.number);
      continue;
    }
    ProjectsSql.insertItem(
      ctx.sql,
      j.itemId,
      { type: j.issue.isPull ? "PullRequest" : "Issue", facts },
      creator,
      ctx.now,
    );
    runWorkflow(ctx, j.itemId, "item_added");
    for (const v of values)
      ProjectsSql.setValue(ctx.sql, j.itemId, v.fieldId, v.stored, ctx.now);
    made.push(j.itemId);
  }
  if (made.length > 0) {
    ProjectsSql.touchProject(ctx.sql, ctx.now);
    await recount(ctx);
  }
  const unreadable = new Set(got.unreadable);
  const reads: Readable = new Set([add.repoId]);
  const addedItems = made.map((id) =>
    seen(reads, ProjectsSql.selectItem(ctx.sql, id) ?? notFound()),
  );
  return {
    ...framed(ctx, addedItems),
    added: addedItems,
    already: numbers.filter((n) => already.has(n)),
    unreadable: numbers.filter((n) => unreadable.has(n)),
  };
}

/**
 * The item's issue or pull request changed (its Repo's project-items/facts, PUT /items/facts): its
 * copy is told again, and the Project's workflows run on it (workflowsOf): closed, a pull request
 * merged, or reopened sets Status as its workflow says, when it's on (GitHub's two defaults: closed
 * and merged set Done). Only on a change of state, so a Status someone set meanwhile stays. 404 when the Project, or its item for the issue, is gone: its Repo forgets it.
 * Answers the item's id and Status, which its Repo keeps. The directory's logins: 1 subrequest.
 */
async function contentChanged(
  ctx: ProjectContext,
  told: Projects.FactsTold,
): Promise<Projects.FactsAnswer> {
  projectOf(ctx);
  const find = (): Projects.ItemVal | undefined => {
    const id = ProjectsSql.itemOfContent(
      ctx.sql,
      told.repoId,
      told.issue.number,
    );
    return id === undefined ? undefined : ProjectsSql.selectItem(ctx.sql, id);
  };
  const before = find() ?? notFound();
  if (before.content.type === "DraftIssue") return notFound();
  const facts = await factsOf(
    ctx,
    {
      repoId: told.repoId,
      owner: Projects.contentFacts(before.content)?.owner ?? notFound(),
      repo: told.repo,
      number: told.issue.number,
    },
    told.issue,
    told.extras,
  );
  // As it is after the read: deleted meanwhile, it's gone.
  const now = find() ?? notFound();
  const was = Projects.contentFacts(now.content) ?? notFound();
  ProjectsSql.setFacts(ctx.sql, now.itemId, facts, ctx.now);
  if (was.state === "open" && facts.state === "closed")
    runWorkflow(
      ctx,
      now.itemId,
      facts.merged && facts.isPull ? "pull_request_merged" : "item_closed",
    );
  else if (was.state === "closed" && facts.state === "open")
    runWorkflow(ctx, now.itemId, "item_reopened");
  return { itemId: now.itemId, status: statusOf(ctx, now.itemId) };
}

/** Each workflow as the Project runs it now: GitHub's default where nobody has changed it. */
function workflowsOf(ctx: ProjectContext): Projects.WorkflowVal[] {
  const changed = ProjectsSql.selectWorkflows(ctx.sql);
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  const options =
    statusId === undefined
      ? []
      : (ProjectsSql.selectField(ctx.sql, statusId)?.options ?? []);
  return Projects.WORKFLOWS.map((w) => {
    const c = changed.get(w.kind);
    const optionId =
      c === undefined
        ? (options.find((o) => o.name === w.status)?.id ?? null)
        : options.some((o) => o.id === c.optionId)
          ? c.optionId
          : null;
    return {
      number: w.number,
      kind: w.kind,
      name: w.name,
      enabled: c?.enabled ?? w.enabled,
      optionId,
      updatedAt: c?.updatedAt ?? null,
    };
  });
}

/**
 * A workflow on the item, when it's on: Status set to its option. Answers whether it set one. Only
 * here, in the Project's own write: an issue's Repo hears of it as its write's answer or tellStatus.
 */
function runWorkflow(
  ctx: ProjectContext,
  itemId: number,
  kind: Projects.WorkflowKind,
): boolean {
  const w = workflowsOf(ctx).find((x) => x.kind === kind);
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  if (
    w === undefined ||
    !w.enabled ||
    w.optionId === null ||
    statusId === undefined
  )
    return false;
  ProjectsSql.setValue(
    ctx.sql,
    itemId,
    statusId,
    { kind: "option", text: w.optionId },
    ctx.now,
  );
  return true;
}

/** GET /workflows: a reader's. */
async function workflows(
  ctx: ProjectContext,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "read", autoAddRepos(ctx));
  return framedWorkflows(ctx, role, readable);
}

const autoAddRepos = (ctx: ProjectContext): number[] => [
  ...new Set(ProjectsSql.selectAutoAdds(ctx.sql).map((a) => a.repoId)),
];

function framedWorkflows(
  ctx: ProjectContext,
  role: Projects.ProjectRole,
  readable: Readable,
): Projects.FramedWorkflows {
  const archive = ProjectsSql.selectAutoArchive(ctx.sql);
  return {
    ...framed(ctx),
    role,
    workflows: workflowsOf(ctx),
    autoArchive:
      archive === undefined
        ? Projects.AUTO_ARCHIVE_DEFAULT
        : {
            enabled: archive.enabled,
            filter: archive.filter,
            updatedAt: archive.updatedAt,
          },
    autoArchivePaused: ((open) =>
      archive?.enabled === true && open > Projects.MAX_COPIED_ITEMS
        ? "Paused: this Project has " +
          open.toLocaleString("en-US") +
          " open items, and auto-archive works on at most " +
          Projects.MAX_COPIED_ITEMS.toLocaleString("en-US") +
          " for now."
        : null)(ProjectsSql.countOpenItems(ctx.sql)),
    // A repository's name is its readers' to see.
    autoAdds: ProjectsSql.selectAutoAdds(ctx.sql).filter((a) =>
      readable.has(a.repoId),
    ),
  };
}

/**
 * A filter a workflow runs by itself: 422 for a part that doesn't apply (a view leaves one out and
 * shows more, but a workflow would archive or add more) and for @me, since nobody is asking.
 */
function checkRunFilter(ctx: ProjectContext, filter: string): string {
  if (filter.length > Projects.MAX_FILTER)
    invalid(`filter is longer than ${String(Projects.MAX_FILTER)} characters`);
  if (/@me\b/i.test(filter))
    invalid(
      "a workflow's filter names people by login: it runs for nobody, so @me is no one",
    );
  const [error] = ProjectsFilter.compile(filter, {
    fields: ProjectsSql.selectFields(ctx.sql),
    callerLogin: undefined,
    now: ctx.now,
  }).errors;
  if (error !== undefined) invalid(`${error.qualifier}: ${error.message}`);
  return filter;
}

/** PUT /workflows/auto-archive: an admin's. Turned on, it looks at once (the alarm: archiveDue). */
async function setAutoArchive(
  ctx: ProjectContext,
  save: Projects.AutoArchiveSave,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "admin", autoAddRepos(ctx));
  if (save.filter === "")
    invalid(
      "auto-archive needs a filter: an empty one would archive everything",
    );
  checkRunFilter(ctx, save.filter);
  ProjectsSql.setAutoArchive(ctx.sql, save, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/** When auto-archive next looks; null when it's off or the Project is closed. */
function archiveNext(sql: SqlStorage): number | null {
  const a = ProjectsSql.selectAutoArchive(sql);
  return a?.enabled === true &&
    ProjectsSql.selectProject(sql)?.closedAt === null
    ? (a.nextAt ?? 0)
    : null;
}

/**
 * After a write, auto-archive looks again within ARCHIVE_SOON, if it's on and would look later: what
 * the write made match its filter goes then. Every write to the Project comes through here (the
 * Domain's fetch).
 */
function archiveSoon(sql: SqlStorage, now: number): void {
  const due = archiveNext(sql);
  if (due !== null && due > now + Projects.ARCHIVE_SOON)
    ProjectsSql.setArchiveNext(sql, now + Projects.ARCHIVE_SOON);
}

/**
 * Auto-archive, when it's due (the object's alarm): every live item the filter matches is archived,
 * MAX_ARCHIVE_PASS at a time, then it's due again in ARCHIVE_EVERY, or at once with more to archive.
 * An item someone restored stays until the filter stops matching it; matched again after that, it goes.
 * A filter that no longer applies whole (its field deleted since) archives nothing. The directory's
 * counts: 1 subrequest, when it archived any.
 */
async function archiveDue(
  sql: SqlStorage,
  indexCounts: ProjectPorts["indexCounts"],
  now: number,
): Promise<void> {
  const due = archiveNext(sql);
  const archive = ProjectsSql.selectAutoArchive(sql);
  const project = ProjectsSql.selectProject(sql);
  if (
    due === null ||
    due > now ||
    archive === undefined ||
    project === undefined
  )
    return;
  const compile = (fields: readonly Projects.FieldVal[]) =>
    ProjectsFilter.compile(archive.filter, {
      fields,
      callerLogin: undefined,
      now,
    });
  // Paused past the copy's size (Projects.MAX_COPIED_ITEMS): the workflow's page says so. It
  // looks again at its next time, so it resumes once the Project is back under.
  if (ProjectsSql.countOpenItems(sql) > Projects.MAX_COPIED_ITEMS) {
    ProjectsSql.setArchiveNext(sql, now + Projects.ARCHIVE_EVERY);
    return;
  }
  const { errors } = compile(ProjectsSql.selectFields(sql));
  const live = errors.length > 0 ? [] : ProjectsSql.selectLiveItems(sql);
  // Matched with the iterations the items name besides the kept ones (an older sprint by title).
  const matched = live.filter(
    compile(fieldsWith(sql, live, [archive.filter])).match,
  );
  const kept = ProjectsSql.selectArchiveKept(sql);
  const found = matched.filter((i) => !kept.has(i.itemId));
  if (errors.length === 0) {
    const still = new Set(matched.map((i) => i.itemId));
    for (const id of kept)
      if (!still.has(id)) ProjectsSql.dropArchiveKept(sql, id);
  }
  const pass = found.slice(0, Projects.MAX_ARCHIVE_PASS);
  for (const i of pass) ProjectsSql.setArchived(sql, i.itemId, now, now);
  ProjectsSql.setArchiveNext(
    sql,
    found.length > pass.length ? now : now + Projects.ARCHIVE_EVERY,
  );
  if (pass.length === 0) return;
  ProjectsSql.touchProject(sql, now);
  await indexCounts(project.id, {
    items: ProjectsSql.countOpenItems(sql),
    fields: ProjectsSql.countFields(sql),
  });
}

/**
 * POST /workflows/auto-add: an admin's who reads the repository's issues and pull requests (the
 * repository says). It's told first, so nothing opened after the answer is missed. The Tenant (1),
 * the repository (1).
 */
async function createAutoAdd(
  ctx: ProjectContext,
  save: Projects.AutoAddSave,
): Promise<Projects.FramedWorkflows> {
  const { project, role, readable } = await allowed(ctx, "admin", [
    ...new Set([...autoAddRepos(ctx), save.repoId]),
  ]);
  const by = callerOf(ctx);
  checkRunFilter(ctx, save.filter);
  const room = (): number => {
    const all = ProjectsSql.selectAutoAdds(ctx.sql);
    if (all.length >= Projects.MAX_AUTO_ADDS)
      invalid(
        `a Project keeps ${String(Projects.MAX_AUTO_ADDS)} auto-add workflows at most`,
      );
    return Math.max(0, ...all.map((a) => a.number)) + 1;
  };
  room();
  await listen(ctx, project.id, save.repoId, save.enabled);
  ProjectsSql.putAutoAdd(ctx.sql, { number: room(), ...save, by }, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/**
 * A repository told whether the Project adds from it. Made or kept on, it's judged as the caller
 * reads it; made off, still judged, since the row names the repository.
 */
async function listen(
  ctx: ProjectContext,
  projectId: number,
  repoId: number,
  on: boolean,
  but?: number,
): Promise<void> {
  await ctx.ports.autoAdd(repoId, projectId, true);
  if (!on) await unlisten(ctx, projectId, repoId, but);
}

/** A repository told it needn't offer, unless another auto-add (than `but`) still takes from it. */
async function unlisten(
  ctx: ProjectContext,
  projectId: number,
  repoId: number,
  but?: number,
): Promise<void> {
  const others = ProjectsSql.selectAutoAdds(ctx.sql).some(
    (a) => a.repoId === repoId && a.enabled && a.number !== but,
  );
  if (!others) await ctx.ports.autoAdd(repoId, projectId, false);
}

/**
 * PATCH /workflows/auto-add/:n: an admin's. Left on, or turned on, it's judged by the repository as
 * the caller reads it, and what it adds is theirs from then on; turning one off needs no more than
 * the Project. The Tenant (1), the repository (1).
 */
async function patchAutoAdd(
  ctx: ProjectContext,
  number: number,
  p: Projects.AutoAddPatch,
): Promise<Projects.FramedWorkflows> {
  const { project, role, readable } = await allowed(
    ctx,
    "admin",
    autoAddRepos(ctx),
  );
  const by = callerOf(ctx);
  const find = (): Projects.AutoAddVal =>
    ProjectsSql.selectAutoAdds(ctx.sql).find((a) => a.number === number) ??
    notFound();
  const was = find();
  const next = {
    ...was,
    by,
    filter: p.filter === null ? was.filter : checkRunFilter(ctx, p.filter),
    enabled: p.enabled ?? was.enabled,
  };
  if (next.enabled) await ctx.ports.autoAdd(was.repoId, project.id, true);
  else await unlisten(ctx, project.id, was.repoId, number);
  find();
  ProjectsSql.putAutoAdd(ctx.sql, next, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/** DELETE /workflows/auto-add/:n: an admin's. The Tenant (1), the repository (1). */
async function deleteAutoAdd(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedWorkflows> {
  const { project, role, readable } = await allowed(
    ctx,
    "admin",
    autoAddRepos(ctx),
  );
  const was =
    ProjectsSql.selectAutoAdds(ctx.sql).find((a) => a.number === number) ??
    notFound();
  await unlisten(ctx, project.id, was.repoId, number);
  ProjectsSql.deleteAutoAdd(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/**
 * PUT /items/offer, from a repository this Project adds from: the issue or pull request is added
 * when an auto-add's filter takes it, as that workflow's person, and "Item added to project" runs
 * on it. Already an item (archived too), it's that item; no filter taking it, a closed Project or a
 * full one, null. 404 when the Project is gone. The directory's logins (1) and counts (1).
 */
async function offered(
  ctx: ProjectContext,
  told: Projects.FactsTold,
): Promise<Projects.OfferAnswer> {
  const none: Projects.OfferAnswer = { itemId: null, status: null };
  const project = projectOf(ctx);
  const { number } = told.issue;
  const answer = (itemId: number): Projects.OfferAnswer => ({
    itemId,
    status: statusOf(ctx, itemId),
  });
  const had = ProjectsSql.itemOfContent(ctx.sql, told.repoId, number);
  if (had !== undefined) return answer(had);
  const rows = (): Projects.AutoAddVal[] =>
    ProjectsSql.selectAutoAdds(ctx.sql).filter(
      (a) => a.enabled && a.repoId === told.repoId,
    );
  const [first] = rows();
  if (first === undefined || project.closedAt !== null) return none;
  const facts = await factsOf(
    ctx,
    { repoId: told.repoId, owner: first.owner, repo: told.repo, number },
    told.issue,
    told.extras,
  );
  // As it is after the read: added by another call, or the workflow changed, meanwhile.
  const raced = ProjectsSql.itemOfContent(ctx.sql, told.repoId, number);
  if (raced !== undefined) return answer(raced);
  const content: Projects.ItemContent = {
    type: told.issue.isPull ? "PullRequest" : "Issue",
    facts,
  };
  const fields = ProjectsSql.selectFields(ctx.sql);
  const taken = rows().find((a) => {
    const { match, errors } = ProjectsFilter.compile(a.filter, {
      fields,
      callerLogin: undefined,
      now: ctx.now,
    });
    return (
      errors.length === 0 &&
      match({
        itemId: 0,
        content,
        creator: a.by,
        position: 0,
        archivedAt: null,
        createdAt: ctx.now,
        updatedAt: ctx.now,
        values: [],
      })
    );
  });
  if (
    taken === undefined ||
    ProjectsSql.countItems(ctx.sql) >= Projects.MAX_ITEMS
  )
    return none;
  const itemId = ProjectsSql.takeItemId(ctx.sql);
  ProjectsSql.insertItem(ctx.sql, itemId, content, taken.by, ctx.now);
  runWorkflow(ctx, itemId, "item_added");
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return answer(itemId);
}

/**
 * PATCH /workflows/:number: an admin's, as GitHub's workflows are the Project admins' to change.
 * 422 for an option that isn't Status's.
 */
async function patchWorkflow(
  ctx: ProjectContext,
  number: number,
  p: Projects.WorkflowPatch,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "admin", autoAddRepos(ctx));
  const now = workflowsOf(ctx).find((w) => w.number === number) ?? notFound();
  if (p.optionId !== null) {
    const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
    const options =
      statusId === undefined
        ? []
        : (ProjectsSql.selectField(ctx.sql, statusId)?.options ?? []);
    if (!options.some((o) => o.id === p.optionId))
      invalid("a workflow sets one of Status's options");
  }
  ProjectsSql.setWorkflow(
    ctx.sql,
    now.kind,
    p.enabled ?? now.enabled,
    p.optionId ?? now.optionId,
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

function checkBody(body: string): string {
  if (body.length > Projects.MAX_BODY)
    invalid(`body is longer than ${String(Projects.MAX_BODY)} characters`);
  return body;
}

async function addDraft(
  ctx: ProjectContext,
  d: Projects.DraftAdd,
): Promise<WithItem> {
  const { project } = await allowed(ctx, "write");
  await mayWriteItems(ctx, project);
  const creator = callerOf(ctx);
  roomForItem(ctx.sql);
  const itemId = ProjectsSql.insertItem(
    ctx.sql,
    ProjectsSql.takeItemId(ctx.sql),
    {
      type: "DraftIssue",
      draft: {
        title: checkTitle(d.title),
        body: checkBody(d.body),
        assignees: [],
      },
    },
    creator,
    ctx.now,
  );
  runWorkflow(ctx, itemId, "item_added");
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return withItem(ctx, itemId, new Set());
}

/**
 * convertProjectV2DraftIssueItemToIssue: a writer's. The draft's title, body and assignees open an
 * issue in the repository, as the caller (its Repo decides whether they may), which then records
 * the membership; the item keeps its id, place and values, and is that issue from then on. 422 for
 * an item that isn't a draft. Subrequests: the Tenant (1), a folder's repository judging the write
 * (1), the issue opened (1), its membership (1), the directory's logins (1).
 */
async function convertDraft(
  ctx: ProjectContext,
  itemId: number,
  to: Projects.ItemConvert,
): Promise<WithItem> {
  const { project } = await allowed(ctx, "write");
  await mayWriteItems(ctx, project);
  const item = ProjectsSql.selectItem(ctx.sql, itemId) ?? notFound();
  if (item.content.type !== "DraftIssue")
    return invalid("Only a draft converts to an issue");
  const draft = item.content.draft;
  const opened = await ctx.ports.open(to.repoId, {
    title: draft.title,
    body: draft.body,
    assignees: draft.assignees.map((a) => a.id),
  });
  const { issue, extras } = await ctx.ports.join(to.repoId, opened.number, {
    projectId: project.id,
    itemId,
  });
  const facts = await factsOf(
    ctx,
    { repoId: to.repoId, owner: to.owner, repo: to.repo, number: issue.number },
    issue,
    extras,
  );
  // Deleted meanwhile: the issue stays in its repository, as any issue removed from a Project does.
  if (ProjectsSql.selectItem(ctx.sql, itemId) === undefined) return notFound();
  ProjectsSql.convertItem(ctx.sql, itemId, facts, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return withItem(ctx, itemId, new Set([to.repoId]));
}

type Stored =
  | { readonly kind: "number"; readonly number: number }
  | {
      readonly kind: "text" | "date" | "option" | "iteration";
      readonly text: string;
    };

/** A value as `field` holds it, or 422 for one it can't. */
function storedOf(
  sql: SqlStorage,
  field: Projects.FieldVal,
  value: Exclude<Projects.ValueSet["value"], null>,
): Stored {
  const raw = "raw" in value ? value.raw : undefined;
  switch (field.dataType) {
    case "TEXT": {
      const text =
        "text" in value
          ? value.text
          : typeof raw === "string"
            ? raw
            : undefined;
      if (text === undefined) return invalid(`${field.name} takes text`);
      if (text.length > 1024)
        invalid(`${field.name} takes at most 1024 characters`);
      return { kind: "text", text };
    }
    case "NUMBER": {
      const n =
        "number" in value
          ? value.number
          : typeof raw === "number"
            ? raw
            : undefined;
      if (n === undefined || !Number.isFinite(n))
        return invalid(`${field.name} takes a number`);
      return { kind: "number", number: n };
    }
    case "DATE": {
      const d =
        "date" in value
          ? value.date
          : typeof raw === "string"
            ? raw
            : undefined;
      if (d === undefined) return invalid(`${field.name} takes a date`);
      return { kind: "date", text: checkDate(d, field.name) };
    }
    case "SINGLE_SELECT": {
      const id =
        "optionId" in value
          ? value.optionId
          : typeof raw === "string"
            ? raw
            : undefined;
      if (id === undefined || !field.options.some((o) => o.id === id))
        return invalid(`${field.name} has no option ${String(id)}`);
      return { kind: "option", text: id };
    }
    case "ITERATION": {
      const id =
        "iterationId" in value
          ? value.iterationId
          : typeof raw === "string"
            ? raw
            : undefined;
      // Any iteration the field holds: one outside the kept window is read by id.
      if (
        id === undefined ||
        field.iteration === null ||
        !(
          field.iteration.iterations.some((i) => i.id === id) ||
          ProjectsSql.hasIteration(sql, field.fieldId, id)
        )
      )
        return invalid(`${field.name} has no iteration ${String(id)}`);
      return { kind: "iteration", text: id };
    }
    default:
      return invalid(
        `${field.name} comes from the issue itself: change it there`,
      );
  }
}

/**
 * A value given by names, as a ValueSet: the field by its name and an option or iteration by its,
 * without regard to case; 422 naming what the Project has when one isn't there.
 */
function namedSetOf(
  fields: readonly Projects.FieldVal[],
  n: Projects.NamedSet,
): Projects.ValueSet {
  const lc = (s: string) => s.toLowerCase();
  const field =
    fields.find((f) => lc(f.name) === lc(n.field)) ??
    invalid(
      `no field ${JSON.stringify(n.field)} here: its fields are ${fields.map((f) => f.name).join(", ")}`,
    );
  const v = n.value;
  if (v === null) return { fieldId: field.fieldId, value: null };
  if (field.dataType === "SINGLE_SELECT") {
    const o =
      typeof v === "string"
        ? field.options.find((x) => lc(x.name) === lc(v))
        : undefined;
    return o === undefined
      ? invalid(
          `${field.name} is one of ${field.options.map((x) => x.name).join(", ")}`,
        )
      : { fieldId: field.fieldId, value: { optionId: o.id } };
  }
  if (field.dataType === "ITERATION") {
    const its = field.iteration?.iterations ?? [];
    const i =
      typeof v === "string"
        ? its.find((x) => lc(x.title) === lc(v))
        : undefined;
    return i === undefined
      ? invalid(`${field.name} is one of ${its.map((x) => x.title).join(", ")}`)
      : { fieldId: field.fieldId, value: { iterationId: i.id } };
  }
  // Text, a number and a date as storedOf reads REST's raw value; anything else it refuses there.
  return { fieldId: field.fieldId, value: { raw: v } };
}

/** An item changed since the caller read it (githost's web's `expect`): the item as it is now. */
class ItemConflict extends Error {
  readonly now: WithItem;
  constructor(now: WithItem) {
    super("This item changed since you read it");
    this.name = "ItemConflict";
    this.now = now;
  }
}

/**
 * An item archived or restored by someone, as it was (`had`). One restored while auto-archive is on is
 * kept from it, so it doesn't go straight back (archiveDue). Every write a person makes goes through here.
 */
function archiveByHand(
  ctx: ProjectContext,
  had: Pick<Projects.ItemVal, "itemId" | "archivedAt">,
  archived: boolean,
): void {
  ProjectsSql.setArchived(
    ctx.sql,
    had.itemId,
    archived ? (had.archivedAt ?? ctx.now) : null,
    ctx.now,
  );
  if (archived) ProjectsSql.dropArchiveKept(ctx.sql, had.itemId);
  else if (
    had.archivedAt !== null &&
    ProjectsSql.selectAutoArchive(ctx.sql)?.enabled === true
  )
    ProjectsSql.keepFromArchive(ctx.sql, had.itemId);
}

/** The item, or 404; with `expect` given and not its updatedAt, ItemConflict. */
function itemExpected(
  ctx: ProjectContext,
  found: Projects.ItemVal | undefined,
  expect: number | null,
  readable: Readable,
): Projects.ItemVal {
  const had = found ?? notFound();
  if (expect !== null && expect !== had.updatedAt) {
    const item = seen(readable, had);
    throw new ItemConflict({ ...framed(ctx, [item]), item });
  }
  return had;
}

/**
 * The item after a write that changed its row and set `sets`, built from what was read before it
 * (`had`) and its row read again: one row, where reading the item whole reads every value it holds
 * (up to MAX_FIELDS), which is what its answer carries.
 */
function itemAfter(
  ctx: ProjectContext,
  had: Projects.ItemVal,
  sets: readonly {
    readonly fieldId: number;
    readonly stored: Stored | undefined;
  }[],
): Projects.ItemVal {
  const row = ProjectsSql.selectItemRow(ctx.sql, had.itemId) ?? notFound();
  const set = new Map(sets.map((x) => [x.fieldId, x.stored]));
  const values = had.values.filter((v) => !set.has(v.fieldId));
  for (const [fieldId, stored] of set)
    if (stored !== undefined)
      values.push(ProjectsSql.storedValue(fieldId, stored));
  return { ...row, values: values.sort((a, b) => a.fieldId - b.fieldId) };
}

/** A stored value as the ValueSet that puts it back. */
function valueSetOf(v: Projects.ItemValue): Projects.ValueSet["value"] {
  switch (v.kind) {
    case "text":
      return { text: v.text };
    case "number":
      return { number: v.number };
    case "date":
      return { date: v.date };
    case "option":
      return { optionId: v.optionId };
    case "iteration":
      return { iterationId: v.iterationId };
  }
}

/** What `fieldIds` held on `had`, and the item before it: the write's ItemBefore. */
function beforeOf(
  ctx: ProjectContext,
  had: Projects.ItemVal,
  fieldIds: readonly number[],
): Projects.ItemBefore {
  return {
    values: fieldIds.map((fieldId) => {
      const v = had.values.find((x) => x.fieldId === fieldId);
      return { fieldId, value: v === undefined ? null : valueSetOf(v) };
    }),
    after: ProjectsSql.itemBefore(ctx.sql, had),
  };
}

/** Moves `itemId` after `after` (null: the top), checking `after` is an item here. */
function moveTo(
  ctx: ProjectContext,
  itemId: number,
  after: number | null,
): void {
  if (after !== null && ProjectsSql.selectItem(ctx.sql, after) === undefined)
    invalid(`no item ${String(after)} here`);
  if (after !== itemId)
    ProjectsSql.moveItem(ctx.sql, itemId, after ?? undefined);
}

/**
 * PATCH /items/:id: values, archived, a draft's own title and body; for githost's web, a move in the
 * same write (a board's drop) and `expect`. The answer says what it changed, as it was.
 */
async function patchItem(
  ctx: ProjectContext,
  itemId: number,
  p: Projects.ItemPatch,
): Promise<Projects.ChangedItem> {
  const found = ProjectsSql.selectItem(ctx.sql, itemId);
  const { project, readable } = await allowed(
    ctx,
    "write",
    found === undefined ? [] : reposOf([found]),
  );
  await mayWriteItems(ctx, project);
  const had = itemExpected(ctx, found, p.expect, readable);
  const fields = ProjectsSql.selectFields(ctx.sql);
  const values = [...p.values, ...p.named.map((n) => namedSetOf(fields, n))];
  const before = beforeOf(
    ctx,
    had,
    values.map((v) => v.fieldId),
  );
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  const sets = values.map((v) => {
    const field =
      byId.get(v.fieldId) ?? invalid(`no field ${String(v.fieldId)} here`);
    if (v.value === null) {
      if (!CUSTOM.has(field.dataType))
        invalid(`${field.name} comes from the issue itself: change it there`);
      return { fieldId: v.fieldId, stored: undefined };
    }
    return { fieldId: v.fieldId, stored: storedOf(ctx.sql, field, v.value) };
  });
  for (const s of sets)
    ProjectsSql.setValue(ctx.sql, itemId, s.fieldId, s.stored, ctx.now);
  if (p.archived !== null) archiveByHand(ctx, had, p.archived);
  if (p.draft !== null) {
    if (had.content.type !== "DraftIssue")
      invalid("only a draft's title and body are the Project's to change");
    else
      ProjectsSql.setDraft(
        ctx.sql,
        itemId,
        {
          ...had.content.draft,
          title:
            p.draft.title === null
              ? had.content.draft.title
              : checkTitle(p.draft.title),
          body:
            p.draft.body === null
              ? had.content.draft.body
              : checkBody(p.draft.body),
        },
        ctx.now,
      );
  }
  if (p.position !== null) moveTo(ctx, itemId, p.position.after);
  ProjectsSql.touchItem(ctx.sql, itemId, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  if (p.archived !== null && p.archived !== (had.archivedAt !== null))
    await recount(ctx);
  const now = itemAfter(ctx, had, sets);
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  if (statusId !== undefined && sets.some((x) => x.fieldId === statusId)) {
    const facts = Projects.contentFacts(had.content);
    if (facts !== undefined)
      await tellStatus(ctx, facts, itemId, statusIn(ctx, now.values));
  }
  const item = seen(readable, now);
  return { ...framed(ctx, [item]), item, before };
}

/** The item's Status option now, by its id and name; null for none. */
function statusOf(ctx: ProjectContext, itemId: number): Projects.ItemStatus {
  return statusIn(ctx, ProjectsSql.selectItem(ctx.sql, itemId)?.values ?? []);
}

/** The Status option among `values`, by its id and name; null for none. */
function statusIn(
  ctx: ProjectContext,
  values: readonly Projects.ItemValue[],
): Projects.ItemStatus {
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  if (statusId === undefined) return null;
  const v = values.find((x) => x.fieldId === statusId);
  if (v?.kind !== "option") return null;
  const o = ProjectsSql.selectField(ctx.sql, statusId)?.options.find(
    (x) => x.id === v.optionId,
  );
  return o === undefined ? null : { optionId: o.id, name: o.name };
}

/**
 * An issue's Repo told its item's new Status, for the issue's `projectItems` (1). If that call
 * fails, the write stands, and the Repo learns it at the issue's next change (contentChanged).
 */
async function tellStatus(
  ctx: ProjectContext,
  facts: Projects.ContentFacts,
  itemId: number,
  status: Projects.ItemStatus = statusOf(ctx, itemId),
): Promise<void> {
  await ctx.ports
    .status(facts.repoId, facts.number, {
      projectId: projectOf(ctx).id,
      itemId,
      status,
    })
    .catch((error: unknown) => {
      console.error(
        "project-items status failed; the Repo learns it at its next change:",
        error instanceof Error ? error.message : String(error),
      );
    });
}

/** updateProjectV2ItemPosition: after an item, or first for null. */
async function moveItem(
  ctx: ProjectContext,
  itemId: number,
  move: Projects.ItemMove,
): Promise<Projects.ChangedItem> {
  const found = ProjectsSql.selectItem(ctx.sql, itemId);
  const { project, readable } = await allowed(
    ctx,
    "write",
    found === undefined ? [] : reposOf([found]),
  );
  await mayWriteItems(ctx, project);
  const had = itemExpected(ctx, found, move.expect, readable);
  const before = beforeOf(ctx, had, []);
  moveTo(ctx, itemId, move.after);
  ProjectsSql.touchItem(ctx.sql, itemId, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  const item = seen(readable, itemAfter(ctx, had, []));
  return { ...framed(ctx, [item]), item, before };
}

/**
 * deleteProjectV2Item. An issue's or pull request's Repo forgets the membership first: it refuses
 * (403) a person whose paths don't cover a folder-Project's folder (the path rule), and that stops
 * the delete. Another failure doesn't: the item goes all the same, and the Repo forgets it at the
 * issue's next change, when this Project answers 404 (contentChanged). It answers the item as it
 * was, as the caller may see it, so whoever deleted it can say what went without reading it first.
 */
async function deleteItem(
  ctx: ProjectContext,
  itemId: number,
): Promise<WithItem> {
  const { project, readable } = await allowed(
    ctx,
    "write",
    reposOfItem(ctx, itemId),
  );
  const was = withItem(ctx, itemId, readable).item;
  const content =
    ProjectsSql.selectItem(ctx.sql, itemId)?.content ?? notFound();
  const facts = Projects.contentFacts(content);
  // The folder's repository judges the leave itself; a draft, or an issue elsewhere, is judged here.
  if (facts === undefined || facts.repoId !== folderOf(project.folder)?.repoId)
    await mayWriteItems(ctx, project);
  if (facts !== undefined)
    await ctx.ports
      .leave(facts.repoId, facts.number, project.id)
      .catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 403) throw error;
        console.error(
          "project-items leave failed; the Repo forgets it at its next change:",
          error instanceof Error ? error.message : String(error),
        );
      });
  if (!ProjectsSql.deleteItem(ctx.sql, itemId)) notFound();
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return { ...framed(ctx), item: was };
}

/** A folder link, `<repoId>:<path>`, read back. */
function folderOf(
  link: string | null,
): { readonly repoId: number; readonly path: string } | undefined {
  const m = link === null ? null : /^(\d+):(.+)$/.exec(link);
  return m === null || m[1] === undefined || m[2] === undefined
    ? undefined
    : { repoId: Number(m[1]), path: m[2] };
}

/**
 * The Project becomes the board of a folder (`PUT /folder`), or of none (`DELETE /folder`): its
 * admin's, and the folder's repository judges the person (contents:write, within their paths) on
 * the new folder and on the old one: lifting a folder's narrowing is a write to that folder too.
 * The Tenant (1), the new folder's Repo (1), the old one's (1), the directory (1).
 */
async function setFolder(
  ctx: ProjectContext,
  to: { readonly repoId: number; readonly path: string } | null,
): Promise<Projects.ProjectVal> {
  const { project } = await allowed(ctx, "admin");
  const was = folderOf(project.folder);
  if (was !== undefined && was.repoId !== to?.repoId) {
    // Another repository: the old folder's lets go first, judging the person on the old folder, so
    // a refusal there leaves the link as it was; a refusal at the new one puts the old one back.
    await ctx.ports.unfolder(was.repoId, project.id);
    if (to !== null)
      await ctx.ports
        .folder(to.repoId, project.id, to.path)
        .catch(async (error: unknown) => {
          await ctx.ports.folder(was.repoId, project.id, was.path);
          throw error;
        });
  } else if (to !== null)
    // The same repository judges the new folder and the one it replaces together.
    await ctx.ports.folder(to.repoId, project.id, to.path);
  const next: Projects.ProjectVal = {
    ...project,
    folder: to === null ? null : String(to.repoId) + ":" + to.path,
    updatedAt: ctx.now,
  };
  ProjectsSql.updateProject(ctx.sql, next, ctx.now);
  await ctx.ports.indexSet(next);
  return next;
}

// ---- views ----

/** Fields GitHub won't group by (docs.github.com/rest/projects/views). */
const UNGROUPABLE = new Set<Projects.FieldType>([
  "TITLE",
  "REVIEWERS",
  "LINKED_PULL_REQUESTS",
  "SUB_ISSUES_PROGRESS",
]);

/** What a new view of `layout` shows: GitHub's Title, Assignees and Status, and a board's Status columns. */
function viewDefaults(
  fields: readonly Projects.FieldVal[],
  layout: Projects.ViewLayout,
): Pick<
  Projects.ViewVal,
  | "layout"
  | "visibleFields"
  | "verticalGroupBy"
  | "sliceBy"
  | "fieldSums"
  | "roadmap"
  | "columns"
> {
  const named = (name: string) => fields.find((f) => f.name === name)?.fieldId;
  const status = named("Status");
  return {
    layout,
    visibleFields:
      layout === "roadmap"
        ? []
        : [named("Title"), named("Assignees"), status].filter(
            (id) => id !== undefined,
          ),
    verticalGroupBy: layout === "board" && status !== undefined ? [status] : [],
    sliceBy: null,
    fieldSums: Projects.SUMS_DEFAULT,
    roadmap: Projects.ROADMAP_DEFAULT,
    columns: Projects.COLUMNS_DEFAULT,
  };
}

function checkViewName(name: string): string {
  const n = name.trim();
  if (n === "") invalid("name can't be blank");
  if (n.length > Projects.MAX_VIEW_NAME)
    invalid(`name is longer than ${String(Projects.MAX_VIEW_NAME)} characters`);
  return n;
}

function checkFilter(filter: string | null): string | null {
  if (filter === null) return null;
  const f = filter.trim();
  if (f.length > Projects.MAX_FILTER)
    invalid(`filter is longer than ${String(Projects.MAX_FILTER)} characters`);
  return f === "" ? null : f;
}

/** The view's settings checked against the Project's fields: 422 naming what's wrong. */
function checkView(
  fields: readonly Projects.FieldVal[],
  v: Projects.ViewVal,
): Projects.ViewVal {
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  const field = (id: number, what: string): Projects.FieldVal =>
    byId.get(id) ?? invalid(`${what}: ${String(id)} isn't a field here`);
  for (const id of v.visibleFields) field(id, "visible_fields");
  if (new Set(v.visibleFields).size !== v.visibleFields.length)
    invalid("visible_fields names a field twice");
  for (const s of v.sortBy) field(s.fieldId, "sort_by");
  for (const [what, ids] of [
    ["group_by", v.groupBy],
    ["vertical_group_by", v.verticalGroupBy],
  ] as const) {
    if (ids.length > 1) invalid(`${what} takes at most one field`);
    for (const id of ids) {
      const f = field(id, what);
      if (UNGROUPABLE.has(f.dataType))
        invalid(`${what}: ${f.name} can't be grouped by`);
    }
  }
  for (const id of v.verticalGroupBy) {
    const f = field(id, "vertical_group_by");
    if (f.dataType !== "SINGLE_SELECT" && f.dataType !== "ITERATION")
      invalid(
        `vertical_group_by: a board's columns are a single select's or an iteration's, not ${f.name}`,
      );
  }
  const dated = (id: number | null, what: string): void => {
    if (id === null) return;
    const f = field(id, what);
    if (f.dataType !== "DATE" && f.dataType !== "ITERATION")
      invalid(`${what}: ${f.name} is no date or iteration field`);
  };
  dated(v.roadmap.startField, "roadmap.start_field");
  dated(v.roadmap.targetField, "roadmap.target_field");
  if (v.sliceBy !== null) {
    const f = field(v.sliceBy, "slice_by");
    if (UNGROUPABLE.has(f.dataType))
      invalid(`slice_by: ${f.name} can't slice a view`);
  }
  for (const id of v.fieldSums.fields) {
    const f = field(id, "field_sums");
    if (f.dataType !== "NUMBER")
      invalid(`field_sums: ${f.name} is no number field`);
  }
  const limits = Object.entries(v.columns.limits);
  if (
    limits.length > MAX_COLUMN_SETTINGS ||
    v.columns.hidden.length > MAX_COLUMN_SETTINGS
  )
    invalid(
      `columns: at most ${String(MAX_COLUMN_SETTINGS)} limits and hidden columns`,
    );
  for (const [, n] of limits)
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_COLUMN_LIMIT)
      invalid(`columns.limits: a limit is 1 to ${String(MAX_COLUMN_LIMIT)}`);
  if (v.roadmap.markers.length > MAX_MARKERS)
    invalid(`roadmap.markers: at most ${String(MAX_MARKERS)}`);
  const markerKeys = v.roadmap.markers.map((m) =>
    m.kind === "milestone" ? m.kind : m.kind + ":" + String(m.fieldId),
  );
  if (new Set(markerKeys).size !== markerKeys.length)
    invalid("roadmap.markers names a marker twice");
  for (const m of v.roadmap.markers)
    if (m.kind !== "milestone") {
      const f = field(m.fieldId, "roadmap.markers");
      if (f.dataType !== (m.kind === "date" ? "DATE" : "ITERATION"))
        invalid(`roadmap.markers: ${f.name} is no ${m.kind} field`);
    }
  return v;
}

/** The most markers a roadmap draws. */
const MAX_MARKERS = 10;
/** The most column limits, and hidden columns, a view keeps (a single select's options and "none"). */
const MAX_COLUMN_SETTINGS = 51;
const MAX_COLUMN_LIMIT = 1000;

async function views(ctx: ProjectContext): Promise<Projects.FramedViews> {
  await allowed(ctx, "read");
  return { ...framed(ctx), views: ProjectsSql.selectViews(ctx.sql) };
}

async function viewOne(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedView> {
  await allowed(ctx, "read");
  return {
    ...framed(ctx),
    view: ProjectsSql.selectView(ctx.sql, number) ?? notFound(),
  };
}

/** createProjectV2View; REST's POST …/views: a writer's. */
async function createView(
  ctx: ProjectContext,
  c: Projects.ViewCreate,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  if (ProjectsSql.countViews(ctx.sql) >= Projects.MAX_VIEWS)
    invalid(`a Project has at most ${String(Projects.MAX_VIEWS)} views`);
  if (c.layout === "roadmap" && c.visibleFields !== null)
    invalid("visible_fields is not applicable to roadmap layout views");
  const fields = ProjectsSql.selectFields(ctx.sql);
  const defaults = viewDefaults(fields, c.layout);
  const caller = ctx.caller ?? notFound();
  const v = checkView(fields, {
    viewId: 0,
    number: 0,
    position: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
    ...defaults,
    name: checkViewName(c.name),
    filter: checkFilter(c.filter),
    visibleFields: c.visibleFields ?? defaults.visibleFields,
    sortBy: c.sortBy,
    groupBy: c.groupBy,
    verticalGroupBy:
      c.verticalGroupBy.length > 0
        ? c.verticalGroupBy
        : defaults.verticalGroupBy,
    sliceBy: c.sliceBy,
    fieldSums: c.fieldSums ?? defaults.fieldSums,
    roadmap: c.roadmap ?? defaults.roadmap,
    columns: c.columns ?? defaults.columns,
    creator: caller,
  });
  const view = ProjectsSql.insertView(ctx.sql, v, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return { ...framed(ctx), view };
}

/** updateProjectV2View, and githost's web's settings: a writer's. */
async function patchView(
  ctx: ProjectContext,
  number: number,
  p: Projects.ViewPatch,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  const layout = p.layout ?? had.layout;
  if (layout === "roadmap" && p.visibleFields !== null)
    invalid("visible_fields is not applicable to roadmap layout views");
  const fields = ProjectsSql.selectFields(ctx.sql);
  // A view made a board gets Status columns unless it has columns already, as GitHub's does.
  const columns =
    p.verticalGroupBy ??
    (layout === "board" && had.verticalGroupBy.length === 0
      ? viewDefaults(fields, "board").verticalGroupBy
      : had.verticalGroupBy);
  const v = checkView(fields, {
    ...had,
    name: p.name === null ? had.name : checkViewName(p.name),
    layout,
    filter: p.filter === null ? had.filter : checkFilter(p.filter),
    visibleFields: p.visibleFields ?? had.visibleFields,
    sortBy: p.sortBy ?? had.sortBy,
    groupBy: p.groupBy ?? had.groupBy,
    verticalGroupBy: columns,
    sliceBy: p.sliceBy === null ? had.sliceBy : p.sliceBy.field,
    fieldSums: p.fieldSums ?? had.fieldSums,
    roadmap: p.roadmap ?? had.roadmap,
    columns: p.columns ?? had.columns,
    updatedAt: ctx.now,
  });
  ProjectsSql.updateView(ctx.sql, v, ctx.now);
  if (p.after !== null) {
    const after = p.after.viewNumber;
    if (after === number) invalid("a view can't go after itself");
    if (after !== null && ProjectsSql.selectView(ctx.sql, after) === undefined)
      invalid(`after: ${String(after)} isn't a view here`);
    ProjectsSql.moveView(ctx.sql, number, after);
  }
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return {
    ...framed(ctx),
    view: p.after === null ? v : (ProjectsSql.selectView(ctx.sql, number) ?? v),
  };
}

/** Take away the retired agents' roles, each its own act by nobody, saying why. */
function sweepRetired(
  ctx: ProjectContext,
  project: Projects.ProjectVal,
  had: readonly Projects.Collaborator[],
  gone: ReadonlyMap<number, "retired" | "revoked">,
): void {
  for (const c of had) {
    if (gone.get(c.person.id) !== "retired") continue;
    ProjectsAudit.act(
      ctx.storage,
      {
        actor: { by: null, through: null, login: null },
        ownerId: project.ownerId,
        now: ctx.now,
        from: { act: null, why: "agent-retired" },
      },
      () => {
        ProjectsSql.setCollaborators(
          ctx.sql,
          [{ person: c.person, role: "none" }],
          ctx.now,
        );
      },
    );
  }
}

/** One column's limit, and whether it's hidden, on a view: a writer's. */
async function patchColumn(
  ctx: ProjectContext,
  number: number,
  c: Projects.ColumnPatch,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  const limits = new Map(Object.entries(had.columns.limits));
  if (c.limit === null) limits.delete(c.key);
  else if (c.limit !== undefined) limits.set(c.key, c.limit);
  const hidden = new Set(had.columns.hidden);
  if (c.hidden === true) hidden.add(c.key);
  else if (c.hidden === false) hidden.delete(c.key);
  const v = checkView(ProjectsSql.selectFields(ctx.sql), {
    ...had,
    columns: { limits: Object.fromEntries(limits), hidden: [...hidden] },
    updatedAt: ctx.now,
  });
  ProjectsSql.updateView(ctx.sql, v, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return { ...framed(ctx), view: v };
}

/**
 * updateProjectV2Collaborators: an admin's. Each set gives a person or an agent a role on this
 * Project, or takes it away ("none"); the answer is every collaborator after it.
 */
async function updateCollaborators(
  ctx: ProjectContext,
  sets: readonly Projects.CollaboratorSet[],
): Promise<Projects.FramedCollaborators> {
  const { project } = await allowed(ctx, "admin");
  const had = ProjectsSql.selectCollaborators(ctx.sql);
  // A retired or revoked agent is neither listed here nor given a role (githost#134). The cap already
  // left its role nothing (roleOf: its grant gives no organization_projects). Retiring is never
  // undone, so a retired agent's role is deleted as the list next changes, and that stands even when
  // the change below is refused. A revoked one's is kept and only left out of the answer: restoring
  // the agent brings it back, and the directory can go on saying revoked for a while after a restore.
  // Any other read that shows collaborators leaves gone agents out too.
  const agents = [
    ...new Set(
      [...had.map((c) => c.person), ...sets.map((x) => x.person)]
        .filter((p) => p.type === "Bot")
        .map((p) => p.id),
    ),
  ];
  const gone =
    agents.length === 0
      ? new Map<number, "retired" | "revoked">()
      : await ctx.ports.agentsGone(agents);
  for (const x of sets)
    if (x.role !== "none" && gone.has(x.person.id))
      invalid(
        `${x.person.login} is ${String(gone.get(x.person.id))}, so it can't be given a role`,
      );
  sweepRetired(ctx, project, had, gone);
  // Counted before the change is written: a refusal leaves the collaborators as the sweep left them.
  const after = new Map(
    ProjectsSql.selectCollaborators(ctx.sql).map((c) => [c.person.id, c.role]),
  );
  for (const s of sets)
    if (s.role === "none") after.delete(s.person.id);
    else after.set(s.person.id, s.role);
  if (after.size > Projects.MAX_COLLABORATORS) {
    // Revoked agents count, since a restore brings them back: say so, as the list doesn't show them.
    const unseen = [...after.keys()].filter((id) => gone.has(id)).length;
    invalid(
      `a Project has at most ${String(Projects.MAX_COLLABORATORS)} collaborators` +
        (unseen === 0
          ? ""
          : `, counting revoked agents that keep their role (${String(unseen)} here)`),
    );
  }
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: projectOf(ctx).ownerId, now: ctx.now },
    () => {
      ProjectsSql.setCollaborators(ctx.sql, sets, ctx.now);
    },
  );
  return {
    ...framed(ctx),
    collaborators: ProjectsSql.selectCollaborators(ctx.sql).filter(
      (c) => !gone.has(c.person.id),
    ),
  };
}

/** GET /access: an admin's, as GitHub's Manage access is. The Tenant (1). */
async function access(ctx: ProjectContext): Promise<Projects.FramedAccess> {
  const { role } = await allowed(ctx, "admin");
  return {
    ...framed(ctx),
    role,
    collaborators: ProjectsSql.selectCollaborators(ctx.sql),
  };
}

/**
 * PUT /base-role: an admin's, on an organization's Project (422 else: a person has no members).
 * What every member may do here; a collaborator's own role holds when it's higher. The Tenant (1).
 */
async function setBaseRole(
  ctx: ProjectContext,
  base: Projects.ProjectRole | "none",
): Promise<Projects.FramedAccess> {
  const { project, role } = await allowed(ctx, "admin");
  if (project.ownerType !== "Organization")
    invalid("only an organization's Project has a base role");
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: project.ownerId, now: ctx.now },
    () => {
      ProjectsSql.setBaseRole(ctx.sql, base, ctx.now);
    },
  );
  return {
    ...framed(ctx),
    role,
    collaborators: ProjectsSql.selectCollaborators(ctx.sql),
  };
}

/** deleteProjectV2View: a writer's; the view as it was. A Project keeps at least one. */
async function deleteView(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  if (ProjectsSql.countViews(ctx.sql) <= 1)
    invalid("a Project keeps at least one view");
  ProjectsSql.deleteView(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return { ...framed(ctx), view: had };
}

/**
 * The open items with their values, from the copy the object keeps (selectLiveItems), for a read
 * that filters, groups, sorts by a field or sums; 422 past Projects.MAX_COPIED_ITEMS, saying so.
 */
function copied(ctx: ProjectContext): Projects.ItemVal[] {
  const open = ProjectsSql.countOpenItems(ctx.sql);
  if (open > Projects.MAX_COPIED_ITEMS) invalid(Projects.tooLarge(open));
  return ProjectsSql.selectLiveItems(ctx.sql);
}

/**
 * Whether a table read is in the Project's own order and nothing more: no filter, sort, grouping,
 * slice or sums, saved or asked. Its page is then read down items_open, not cut from the copy.
 */
function inOrderOnly(view: Projects.ViewVal, q: Projects.GridQuery): boolean {
  const sums = q.fieldSums ?? view.fieldSums;
  return (
    (q.layout ?? view.layout) === "table" &&
    (q.filter ?? view.filter ?? "").trim() === "" &&
    (q.sortBy ?? view.sortBy).length === 0 &&
    (q.groupBy ?? view.groupBy).length === 0 &&
    (q.sliceBy === null ? view.sliceBy : q.sliceBy.field) === null &&
    !sums.count &&
    sums.fields.length === 0
  );
}

/**
 * A table in the Project's order: one page of open items down items_open (its cell's `after` a
 * keyset cursor), drawn by the grid as it draws any table, with the count kept on the Project's
 * row. Rows: the page and its values, whatever the Project's size.
 */
async function gridInOrder(
  ctx: ProjectContext,
  view: Projects.ViewVal,
  views: readonly Projects.ViewVal[],
  query: Projects.GridQuery,
): Promise<Projects.Grid> {
  const after = "cell" in query.page ? query.page.cell.after : null;
  const got = ProjectsSql.selectItems(ctx.sql, {
    archived: "no",
    first: Math.max(1, Math.min(Projects.MAX_PER_CELL, query.perCell)),
    after: after === null ? undefined : parseCursor(after),
  });
  const { project, role, readable } = await allowed(
    ctx,
    "read",
    reposOf(got.items),
  );
  const items = got.items.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [view.filter]);
  const drawn = ProjectsGrid.grid({
    project,
    fields,
    view,
    // The grid pages its one cell itself: this is that page, so it's asked from the start.
    query: { ...query, page: { groups: { after: null } } },
    items,
    callerLogin: ctx.caller?.login,
    now: ctx.now,
    role,
    views,
  });
  const last = got.items.at(-1);
  const cellAfter = got.more && last !== undefined ? cursorOf(last) : null;
  return {
    ...drawn,
    total: got.total,
    columns: drawn.columns.map((c) => ({ ...c, count: got.total })),
    groups: drawn.groups.map((g) => ({
      ...g,
      count: got.total,
      cells: g.cells.map((c) => ({ ...c, count: got.total, after: cellAfter })),
    })),
  };
}

/**
 * A board's or a table's one read (projects-grid.ts): the view, the caller's unsaved overrides, its
 * items filtered, grouped, sorted and paged in this object. The Tenant (1), whatever the items.
 */
async function grid(
  ctx: ProjectContext,
  number: number,
  query: Projects.GridQuery,
): Promise<Projects.Grid> {
  {
    const views = ProjectsSql.selectViews(ctx.sql);
    const view = views.find((v) => v.number === number);
    if (view !== undefined && inOrderOnly(view, query))
      return gridInOrder(ctx, view, views, query);
  }
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  const views = ProjectsSql.selectViews(ctx.sql);
  const view = views.find((v) => v.number === number) ?? notFound();
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [query.filter ?? view.filter]);
  // Overrides are checked as a saved view's would be: a field here, groupable, one at most.
  checkView(fields, {
    ...view,
    sortBy: query.sortBy ?? view.sortBy,
    groupBy: query.groupBy ?? view.groupBy,
    verticalGroupBy: query.verticalGroupBy ?? view.verticalGroupBy,
  });
  return ProjectsGrid.grid({
    project,
    fields,
    view,
    query,
    items,
    callerLogin: ctx.caller?.login,
    now: ctx.now,
    role,
    views,
  });
}

/**
 * A roadmap's one read (projects-grid.ts roadmap): the grid's, one column, with bars, spans, marker
 * dates, iterations and milestones. The Tenant (1), whatever the items.
 */
async function roadmap(
  ctx: ProjectContext,
  number: number,
  query: Projects.RoadmapQuery,
): Promise<Projects.Roadmap> {
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  const views = ProjectsSql.selectViews(ctx.sql);
  const view = views.find((v) => v.number === number) ?? notFound();
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [query.filter ?? view.filter]);
  // Overrides are checked as a saved view's would be: start and target date or iteration fields.
  checkView(fields, {
    ...view,
    sortBy: query.sortBy ?? view.sortBy,
    groupBy: query.groupBy ?? view.groupBy,
    verticalGroupBy: [],
    roadmap: {
      ...view.roadmap,
      startField: query.startField ?? view.roadmap.startField,
      targetField: query.targetField ?? view.roadmap.targetField,
      markers: query.markers ?? view.roadmap.markers,
    },
  });
  return ProjectsGrid.roadmap({
    project,
    fields,
    view,
    query,
    items,
    callerLogin: ctx.caller?.login,
    now: ctx.now,
    role,
    views,
  });
}

/**
 * A view page's one read (roadmap-ux): the roadmap when the applied layout (the query's, else the
 * view's) is a roadmap, else the grid, so the web needn't know the saved layout before it reads.
 * The Tenant (1), as either.
 */
async function page(
  ctx: ProjectContext,
  number: number,
  query: Projects.RoadmapQuery,
): Promise<Projects.ViewPage> {
  const view = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  return (query.layout ?? view.layout) === "roadmap"
    ? {
        kind: "roadmap",
        roadmap: await roadmap(ctx, number, {
          ...query,
          verticalGroupBy: null,
        }),
      }
    : { kind: "grid", grid: await grid(ctx, number, query) };
}

/**
 * GitHub's view items (GET …/views/{n}/items): the view's filter, in its order, a page. A view with
 * no filter and no sort is in the Project's own order: its page is read down items_position, a page's
 * rows and their values, with a cursor on (position, id). Any other is cut from the open items the
 * object keeps (selectLiveItems), read whole on the first such read of a wake.
 */
async function viewItems(
  ctx: ProjectContext,
  number: number,
  q: Projects.ViewItemsQuery,
): Promise<Projects.FramedViewItems> {
  const views = ProjectsSql.selectViews(ctx.sql);
  const view =
    (number === 0 ? views[0] : views.find((v) => v.number === number)) ??
    notFound();
  if ((view.filter ?? "").trim() === "" && view.sortBy.length === 0) {
    const got = ProjectsSql.selectItems(ctx.sql, {
      archived: "no",
      first: q.first,
      after: q.after === null ? undefined : parseCursor(q.after),
    });
    const kept = q.texts ? Projects.withinTextRepos(got.items) : got.items;
    const more = got.more || kept.length < got.items.length;
    const { project, readable } = await allowed(ctx, "read", reposOf(kept));
    const rows = kept.map((i) => seen(readable, i));
    const last = kept.at(-1);
    return {
      project,
      fields: fieldsWith(ctx.sql, rows, [view.filter]),
      page: {
        rows,
        total: got.total,
        after: more && last !== undefined ? cursorOf(last) : null,
      },
      view,
      views,
    };
  }
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [view.filter]);
  const got = ProjectsGrid.viewItems(
    {
      project,
      fields,
      view,
      items,
      callerLogin: ctx.caller?.login,
      now: ctx.now,
      role,
      views,
    },
    q,
  );
  return {
    project,
    fields,
    page: { rows: got.items, total: got.total, after: got.after },
    view,
    views,
  };
}

// ---- insights ----

/** The chart a Project shows before any is saved: its items by Status, a column each. */
function defaultChart(fields: readonly Projects.FieldVal[]): Projects.ChartVal {
  const status = fields.find(
    (f) => f.name === "Status" && f.dataType === "SINGLE_SELECT",
  );
  return {
    number: 0,
    name: "Status",
    layout: "column",
    xField:
      (status ?? fields.find((f) => !UNGROUPABLE.has(f.dataType)))?.fieldId ??
      0,
    groupField: null,
    sumField: null,
    filter: null,
  };
}

/** A saved chart as read: a field since deleted falls back (X to the default's, the rest to none). */
function resolveChart(
  fields: readonly Projects.FieldVal[],
  c: Projects.ChartVal,
): Projects.ChartVal {
  const has = (id: number | null): boolean =>
    id !== null && fields.some((f) => f.fieldId === id);
  return {
    ...c,
    xField: has(c.xField) ? c.xField : defaultChart(fields).xField,
    groupField: has(c.groupField) ? c.groupField : null,
    sumField: has(c.sumField) ? c.sumField : null,
  };
}

/** 422 unless X and the grouping are groupable fields here (not the same one) and the sum a number field. */
function checkChart(
  fields: readonly Projects.FieldVal[],
  c: Projects.ChartSave,
): Projects.ChartSave {
  const groupable = (id: number, what: string): void => {
    const f = fields.find((x) => x.fieldId === id);
    if (f === undefined) invalid(`${what} is not a field of this Project`);
    else if (UNGROUPABLE.has(f.dataType))
      invalid(`a chart can't put ${f.name} on ${what}`);
  };
  groupable(c.xField, "the X axis");
  if (c.groupField !== null) {
    groupable(c.groupField, "its grouping");
    if (c.groupField === c.xField)
      invalid("a chart groups by a field other than its X axis");
  }
  if (c.sumField !== null) {
    const f = fields.find((x) => x.fieldId === c.sumField);
    if (f?.dataType !== "NUMBER") invalid("a chart sums a number field");
  }
  if (c.name.trim() === "") invalid("a chart has a name");
  if (c.name.length > Projects.MAX_VIEW_NAME)
    invalid("the chart's name is too long");
  return { ...c, name: c.name.trim() };
}

/**
 * GitHub's Insights (current charts): one chart drawn from this object's items (the saved chart
 * `q.chart`, the default when none is saved, the query's unsaved changes applied), and every saved
 * chart for the list. Redacted before filtering, as a view's read is. The Tenant (1), whatever the items.
 */
async function insights(
  ctx: ProjectContext,
  q: Projects.InsightsQuery,
): Promise<Projects.Insights> {
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  // One the caller can't read has no values to them: counted, it would stand under "No Status".
  const items = live
    .map((i) => seen(readable, i))
    .filter((i) => i.content.type !== "Redacted");
  const named = fieldsWith(ctx.sql, items);
  const charts = ProjectsSql.selectCharts(ctx.sql).map((c) =>
    resolveChart(named, c),
  );
  const saved =
    q.chart === null || q.chart === 0
      ? (charts[0] ?? defaultChart(named))
      : (charts.find((c) => c.number === q.chart) ?? notFound());
  const drawn: Projects.ChartVal = {
    ...saved,
    layout: q.layout ?? saved.layout,
    xField: q.xField ?? saved.xField,
    groupField: q.groupField === null ? saved.groupField : q.groupField.field,
    sumField: q.sumField === null ? saved.sumField : q.sumField.field,
    filter:
      q.filter === null ? saved.filter : q.filter === "" ? null : q.filter,
  };
  // With the iterations the drawn filter names by title (an older sprint's).
  const fields = ProjectsSql.fieldsTitled(ctx.sql, named, [drawn.filter]);
  const { number: _n, ...save } = drawn;
  checkChart(fields, save);
  return {
    project,
    fields,
    role,
    charts,
    chart: drawn,
    ...ProjectsGrid.chart({
      fields,
      chart: drawn,
      items,
      callerLogin: ctx.caller?.login,
      now: ctx.now,
    }),
    unread: live.length - items.length,
  };
}

/**
 * GitHub's burn-up: the filter's items open, completed, not planned and closed over the range, as
 * projects-burnup.ts walks them back. Redacted before filtering, as insights() is. Rows read: the copy
 * of the open items (MAX_COPIED_ITEMS at most), and the changes in range, MAX_STATE_ROWS at most down
 * item_states_at. The Tenant (1), whatever the items.
 */
async function burnup(
  ctx: ProjectContext,
  q: Projects.BurnupQuery,
): Promise<Projects.Burnup> {
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  const readableItems = live
    .map((i) => seen(readable, i))
    .filter((i) => i.content.type !== "Redacted");
  const named = fieldsWith(ctx.sql, readableItems);
  const fields = ProjectsSql.fieldsTitled(ctx.sql, named, [q.filter]);
  const { match, errors } = ProjectsFilter.compile(q.filter ?? "", {
    fields,
    callerLogin: ctx.caller?.login,
    now: ctx.now,
  });
  const items = readableItems.filter(match);
  const asked = ProjectsBurnup.rangeFrom(q.range, items, ctx.now);
  const states = ProjectsSql.selectStates(
    ctx.sql,
    asked,
    Projects.MAX_STATE_ROWS,
  );
  // Past the most read, the chart starts at the oldest change read: before it, a state is a guess.
  const cut =
    states.length >= Projects.MAX_STATE_ROWS
      ? (states[states.length - 1]?.at ?? null)
      : null;
  const from = cut ?? asked;
  const { step, points } = ProjectsBurnup.burnupPoints({
    items,
    states,
    from,
    to: ctx.now,
  });
  return {
    project,
    fields,
    role,
    range: q.range,
    charts: ProjectsSql.selectCharts(ctx.sql).map((c) =>
      resolveChart(named, c),
    ),
    step,
    points,
    from,
    to: ctx.now,
    historyFrom: ProjectsSql.statesFrom(ctx.sql),
    cut,
    total: items.length,
    unread: live.length - readableItems.length,
    filterErrors: errors,
  };
}

/** POST /charts: a writer's, as GitHub's charts are (MAX_CHARTS at most). Returns its number. */
async function createChart(
  ctx: ProjectContext,
  c: Projects.ChartSave,
): Promise<number> {
  await allowed(ctx, "write");
  const fields = ProjectsSql.selectFields(ctx.sql);
  const save = checkChart(fields, c);
  if (ProjectsSql.countCharts(ctx.sql) >= Projects.MAX_CHARTS)
    invalid(`a Project keeps ${String(Projects.MAX_CHARTS)} charts at most`);
  const number = ProjectsSql.insertChart(ctx.sql, save, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return number;
}

/** PATCH /charts/:n: a writer's; what's left out stays. */
async function patchChart(
  ctx: ProjectContext,
  number: number,
  p: Partial<Projects.ChartSave>,
): Promise<number> {
  await allowed(ctx, "write");
  const fields = ProjectsSql.selectFields(ctx.sql);
  const now =
    ProjectsSql.selectCharts(ctx.sql).find((c) => c.number === number) ??
    notFound();
  const { number: _n, ...was } = resolveChart(fields, now);
  ProjectsSql.updateChart(
    ctx.sql,
    number,
    checkChart(fields, { ...was, ...p }),
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return number;
}

/** DELETE /charts/:n: a writer's. */
async function deleteChart(ctx: ProjectContext, number: number): Promise<void> {
  await allowed(ctx, "write");
  if (!ProjectsSql.selectCharts(ctx.sql).some((c) => c.number === number))
    notFound();
  ProjectsSql.deleteChart(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
}

export type {
  ProjectCaller,
  ProjectContext,
  ProjectPorts,
  WithField,
  WithItem,
};
export {
  grid,
  access,
  setBaseRole,
  updateCollaborators,
  page,
  roadmap,
  viewItems,
  createView,
  deleteView,
  patchView,
  patchColumn,
  viewOne,
  views,
  ItemConflict,
  STATUS_OPTIONS,
  addDraft,
  convertDraft,
  copy,
  template,
  texts,
  contains,
  workflows,
  patchWorkflow,
  setAutoArchive,
  archiveNext,
  archiveDue,
  archiveSoon,
  createAutoAdd,
  patchAutoAdd,
  deleteAutoAdd,
  offered,
  insights,
  burnup,
  createChart,
  patchChart,
  deleteChart,
  addItem,
  addItems,
  archive,
  contentChanged,
  create,
  createField,
  deleteField,
  deleteItem,
  field,
  fields,
  item,
  items,
  link,
  moveItem,
  patch,
  patchField,
  fieldUse,
  patchOption,
  patchItem,
  remove,
  setArchived,
  setFolder,
  roleOf,
  view,
};
