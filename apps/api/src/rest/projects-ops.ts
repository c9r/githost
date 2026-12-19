// GitHub's Projects REST (docs.github.com/en/rest/projects; program projects/design/idb-projects/
// PROJECTS-V2.md): projects, fields, items and drafts, for an organization or a person.
//
//   GET    /orgs/:org/projectsV2                          → the org's Projects the caller sees
//   GET    /orgs/:org/projectsV2/:n                       → a Project
//   GET    /orgs/:org/projectsV2/:n/fields                → its fields
//   POST   /orgs/:org/projectsV2/:n/fields                → 201 a field
//   GET    /orgs/:org/projectsV2/:n/fields/:field_id      → a field
//   GET    /orgs/:org/projectsV2/:n/items                 → a page of items (?fields, ?per_page, ?after)
//   POST   /orgs/:org/projectsV2/:n/items                 → 201 an issue or pull request added
//   GET    /orgs/:org/projectsV2/:n/items/:item_id        → an item
//   PATCH  /orgs/:org/projectsV2/:n/items/:item_id        → its values set
//   DELETE /orgs/:org/projectsV2/:n/items/:item_id        → 204
//   POST   /orgs/:org/projectsV2/:n/drafts                → 201 a draft
// and each again under /users/:username (drafts under /user/:user_id, GitHub's own path).
//
// Each is one directory read for the Project (its owner's login and number in one statement) and
// one call to it on the caller's seal; the Project decides who may. A list is the directory and
// the owner's Tenant once, for whether the caller sees its private Projects; an item added by owner,
// repository and number reads that repository's id from the directory first.
import { batch, reads, type Query, type Reads } from "@githost/directory/read";
import {
  listAfter,
  listCursor,
  listedProjects,
  NEWEST_NUMBER,
  projectByNumber,
  type DirectoryProject,
  type ProjectsSeen,
} from "@githost/directory/project-reads";
import {
  issueId,
  issueOf,
  nodeId,
  projectNodeId,
} from "@githost/github-shapes/ids";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as Projects from "@githost/repo/projects";
import * as TenantClient from "@githost/repo/tenant";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  originOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** Each route's subrequests beyond the caller's. */
const BOUNDS = {
  /** The owner (1), the owner's Tenant for what the caller sees (1), the page with its counts (1). */
  list: 3,
  /** The Project in the directory (1), the Project (1). */
  one: 2,
  /** Items, a page, one read or changed: as `one`, and what their issues say now (1). */
  items: 3,
  /** As `items`, and the repository's id from the directory (1). */
  addItem: 4,
  /** And the owner's login by its id, GitHub's `/user/:user_id` path (1). */
  userDraft: 3,
} as const;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** `orgs` or `users` as the path says it, and the kind of owner it means. */
type OwnerKind = "orgs" | "users";

/** Where a REST call's Project is: the path's owner and number. */
interface ProjectPath {
  readonly kind: OwnerKind;
  readonly owner: string;
  readonly number: number;
}

/** A project number from the path: 404 for anything that can't be one. */
const numberOf = (raw: string): number =>
  /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : notFound();

/** The Project the path names, or 404 (an org's path names an org's Project, a user's a user's). */
async function located(
  call: RestCall,
  path: ProjectPath,
): Promise<DirectoryProject> {
  const found = await projectByNumber(
    reads(call.env.directory),
    path.owner,
    path.number,
  );
  if (found === undefined) return notFound();
  const isOrg = found.ownerType === "Organization";
  if ((path.kind === "orgs") !== isOrg) return notFound();
  return found;
}

/** One directory statement's rows. One subrequest. */
async function rows<T>(r: Reads, q: Query<T[]>): Promise<T[]> {
  const [out] = await batch(r, [q] as const);
  return out;
}

const access = (
  call: RestCall,
  caller: RestCaller,
): Projects.ProjectAccess => ({
  ProjectDomain: call.env.ProjectDomain,
  token: caller.job === undefined ? caller.seal : undefined,
});

// ---- shapes (GitHub's REST) ----

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);

const rawHtml = (s: string) => ({ raw: s, html: escapeHtml(s) });

const person = (origin: string, p: Projects.ProjectPerson) =>
  simpleUser(origin, {
    id: p.id,
    login: p.login,
    type: p.type,
  } satisfies Account);

function projectUrl(origin: string, p: Projects.ProjectVal): string {
  return (
    origin +
    "/api/v3/" +
    (p.ownerType === "Organization" ? "orgs" : "users") +
    "/" +
    encodeURIComponent(p.ownerLogin) +
    "/projectsV2/" +
    String(p.number)
  );
}

function projectShape(origin: string, p: Projects.ProjectVal) {
  return {
    id: p.id,
    node_id: projectNodeId("ProjectV2", p.id),
    owner: simpleUser(origin, {
      id: p.ownerId,
      login: p.ownerLogin,
      type: p.ownerType,
    }),
    creator: person(origin, p.creator),
    title: p.title,
    description: p.shortDescription,
    short_description: p.shortDescription,
    public: p.public,
    closed_at: iso(p.closedAt),
    created_at: iso(p.createdAt),
    updated_at: iso(p.updatedAt),
    number: p.number,
    deleted_at: null,
    deleted_by: null,
    state: p.closedAt === null ? "open" : "closed",
    is_template: p.template,
    latest_status_update: null,
  };
}

/** A Project as the directory lists it: no creator there, so the owner stands in. */
function listedShape(origin: string, p: DirectoryProject) {
  const owner = simpleUser(origin, {
    id: p.ownerId,
    login: p.ownerLogin,
    type: p.ownerType,
  });
  return {
    id: p.id,
    node_id: projectNodeId("ProjectV2", p.id),
    owner,
    creator: owner,
    title: p.title,
    description: null,
    short_description: null,
    public: p.public,
    closed_at: p.closed ? iso(p.updatedAt) : null,
    created_at: iso(p.createdAt),
    updated_at: iso(p.updatedAt),
    number: p.number,
    deleted_at: null,
    deleted_by: null,
    state: p.closed ? "closed" : "open",
    is_template: p.template,
    latest_status_update: null,
  };
}

const fieldNodeType = (f: Projects.FieldVal) =>
  f.dataType === "SINGLE_SELECT"
    ? "ProjectV2SingleSelectField"
    : f.dataType === "ITERATION"
      ? "ProjectV2IterationField"
      : "ProjectV2Field";

/** An iteration is over once its last day has passed. */
const completed = (it: Projects.FieldIteration, now: number): boolean =>
  Date.parse(it.startDate + "T00:00:00Z") + it.duration * 86_400_000 <= now;

function fieldShape(
  origin: string,
  p: Projects.ProjectVal,
  f: Projects.FieldVal,
  now: number,
) {
  return {
    id: f.fieldId,
    node_id: projectNodeId(fieldNodeType(f), p.id, f.fieldId),
    project_url: projectUrl(origin, p),
    name: f.name,
    data_type: f.dataType.toLowerCase(),
    ...(f.dataType === "SINGLE_SELECT"
      ? {
          options: f.options.map((o) => ({
            id: o.id,
            name: rawHtml(o.name),
            description: rawHtml(o.description),
            color: o.color,
          })),
        }
      : {}),
    ...(f.iteration === null
      ? {}
      : {
          configuration: {
            start_day: f.iteration.startDay,
            duration: f.iteration.duration,
            iterations: f.iteration.iterations.map((it) => ({
              id: it.id,
              start_date: it.startDate,
              duration: it.duration,
              title: rawHtml(it.title),
              completed: completed(it, now),
            })),
          },
        }),
    created_at: iso(f.createdAt),
    updated_at: iso(f.updatedAt),
  };
}

const repoNaming = (f: Projects.ContentFacts) => ({
  id: f.repoId,
  owner: f.owner,
  name: f.repo,
});

const contentUrls = (origin: string, f: Projects.ContentFacts) => {
  const repo = encodeURIComponent(f.owner) + "/" + encodeURIComponent(f.repo);
  return {
    url: origin + "/api/v3/repos/" + repo + "/issues/" + String(f.number),
    html_url:
      origin +
      "/" +
      repo +
      (f.isPull ? "/pull/" : "/issues/") +
      String(f.number),
    repository_url: origin + "/api/v3/repos/" + repo,
  };
};

const milestoneShape = (f: Projects.ContentFacts) =>
  f.milestone === null
    ? null
    : {
        number: f.milestone.number,
        title: f.milestone.title,
        description: f.milestone.description,
        state: f.milestone.state,
        due_on: iso(f.milestone.dueOn),
      };

const labelsShape = (f: Projects.ContentFacts) =>
  f.labels.map((l) => ({
    name: l.name,
    color: l.color,
    description: l.description,
  }));

/** `text`: what its issue or pull request says now (textsOf); null for one that couldn't be read. */
function contentShape(
  origin: string,
  p: Projects.ProjectVal,
  item: Projects.ItemVal,
  text: string | null,
) {
  const c = item.content;
  if (c.type === "DraftIssue")
    return {
      id: item.itemId,
      node_id: projectNodeId("DraftIssue", p.id, item.itemId),
      title: c.draft.title,
      body: c.draft.body,
      user: person(origin, item.creator),
      created_at: iso(item.createdAt),
      updated_at: iso(item.updatedAt),
    };
  // A redacted item (its repository not the caller's to read) has no content, as GitHub answers.
  if (c.type === "Redacted") return null;
  const f = c.facts;
  const urls = contentUrls(origin, f);
  return {
    id: f.number,
    node_id: nodeId(
      f.isPull ? "PullRequest" : "Issue",
      repoNaming(f),
      f.number,
    ),
    number: f.number,
    title: f.title,
    body: text,
    state: f.state,
    state_reason: f.stateReason,
    ...urls,
    user: f.author === null ? null : person(origin, f.author),
    labels: labelsShape(f),
    assignees: f.assignees.map((a) => person(origin, a)),
    milestone: milestoneShape(f),
    type: f.type === null ? null : { name: f.type },
    sub_issues_summary: {
      total: f.subIssues.total,
      completed: f.subIssues.completed,
      percent_completed:
        f.subIssues.total === 0
          ? 0
          : Math.floor((f.subIssues.completed * 100) / f.subIssues.total),
    },
    created_at: iso(f.createdAt),
    updated_at: iso(f.updatedAt),
    closed_at: iso(f.closedAt),
    ...(f.isPull
      ? {
          pull_request: {
            url: urls.url.replace("/issues/", "/pulls/"),
            html_url: urls.html_url,
          },
        }
      : {}),
  };
}

/** One field's value on an item, as GitHub's REST item writes it; null for none. */
function valueOf(
  origin: string,
  field: Projects.FieldVal,
  item: Projects.ItemVal,
): unknown {
  const c = item.content;
  const facts = Projects.contentFacts(c);
  const own = item.values.find((v) => v.fieldId === field.fieldId);
  switch (field.dataType) {
    case "TITLE":
      return c.type === "DraftIssue"
        ? { ...rawHtml(c.draft.title), is_draft: true }
        : facts === undefined
          ? null
          : {
              ...rawHtml(facts.title),
              number: facts.number,
              url: contentUrls(origin, facts).html_url,
              issue_id: issueId(facts.repoId, facts.number),
              state: facts.state,
              state_reason: facts.stateReason,
              is_draft: false,
            };
    case "ASSIGNEES":
      return (
        c.type === "DraftIssue" ? c.draft.assignees : (facts?.assignees ?? [])
      ).map((a) => person(origin, a));
    case "LABELS":
      return facts === undefined ? [] : labelsShape(facts);
    case "MILESTONE":
      return facts === undefined ? null : milestoneShape(facts);
    case "REPOSITORY":
      return facts === undefined
        ? null
        : {
            id: facts.repoId,
            name: facts.repo,
            full_name: facts.owner + "/" + facts.repo,
            html_url: origin + "/" + facts.owner + "/" + facts.repo,
          };
    case "ISSUE_TYPE":
      return facts?.type === null || facts === undefined
        ? null
        : { name: facts.type };
    case "PARENT_ISSUE":
      return facts?.parent === null || facts === undefined
        ? null
        : { number: facts.parent };
    case "SUB_ISSUES_PROGRESS":
      return facts === undefined || facts.subIssues.total === 0
        ? null
        : {
            total: facts.subIssues.total,
            completed: facts.subIssues.completed,
          };
    case "TEXT":
      return own?.kind === "text" ? own.text : null;
    case "NUMBER":
      return own?.kind === "number" ? own.number : null;
    case "DATE":
      return own?.kind === "date" ? own.date : null;
    case "SINGLE_SELECT": {
      const o =
        own?.kind === "option"
          ? field.options.find((x) => x.id === own.optionId)
          : undefined;
      return o === undefined
        ? null
        : {
            id: o.id,
            name: rawHtml(o.name),
            color: o.color,
            description: rawHtml(o.description),
          };
    }
    case "ITERATION": {
      const it =
        own?.kind === "iteration"
          ? field.iteration?.iterations.find((x) => x.id === own.iterationId)
          : undefined;
      return it === undefined
        ? null
        : {
            id: it.id,
            title: rawHtml(it.title),
            start_date: it.startDate,
            duration: it.duration,
          };
    }
    case "LINKED_PULL_REQUESTS":
      return (facts?.linkedPulls ?? []).map((p) => ({
        number: p.number,
        title: p.title,
        state: p.state,
        merged: p.merged,
        draft: p.draft,
        html_url:
          origin +
          "/" +
          (facts?.owner ?? "") +
          "/" +
          (facts?.repo ?? "") +
          "/pull/" +
          String(p.number),
      }));
    case "REVIEWERS":
      return (facts?.reviewers ?? []).map((r) => person(origin, r.person));
  }
}

function itemShape(
  origin: string,
  p: Projects.ProjectVal,
  item: Projects.ItemVal,
  fields: readonly Projects.FieldVal[] | undefined,
  texts: ReadonlyMap<number, string>,
) {
  const base = projectUrl(origin, p);
  return {
    id: item.itemId,
    node_id: projectNodeId("ProjectV2Item", p.id, item.itemId),
    project_url: base,
    content_type: item.content.type,
    content: contentShape(origin, p, item, texts.get(item.itemId) ?? null),
    creator: person(origin, item.creator),
    created_at: iso(item.createdAt),
    updated_at: iso(item.updatedAt),
    archived_at: iso(item.archivedAt),
    item_url: base + "/items/" + String(item.itemId),
    ...(fields === undefined
      ? {}
      : {
          fields: fields.map((f) => ({
            id: f.fieldId,
            name: f.name,
            data_type: f.dataType.toLowerCase(),
            value: valueOf(origin, f, item),
          })),
        }),
  };
}

// ---- query parameters ----

/** `per_page`: 1 to 100, 30 by default (GitHub's). */
function perPageOf(url: URL): number {
  const raw = url.searchParams.get("per_page");
  if (raw === null || raw === "") return 30;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1
    ? Math.min(n, 100)
    : unprocessable("per_page must be 1 to 100");
}

/**
 * `fields`: field ids, as `fields=1,2` or `fields[]=1&fields[]=2`. Absent, the title alone, as
 * GitHub answers.
 */
function fieldIdsOf(url: URL): readonly number[] | undefined {
  const given = [
    ...url.searchParams.getAll("fields"),
    ...url.searchParams.getAll("fields[]"),
  ].flatMap((v) => v.split(","));
  if (given.length === 0) return undefined;
  return given.map((v) => {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) && n > 0
      ? n
      : unprocessable("fields must be field ids");
  });
}

/** The fields an item list shows: those asked, else the Title. */
function shownFields(
  all: readonly Projects.FieldVal[],
  asked: readonly number[] | undefined,
): Projects.FieldVal[] {
  if (asked === undefined) return all.filter((f) => f.dataType === "TITLE");
  return asked.map(
    (id) =>
      all.find((f) => f.fieldId === id) ??
      unprocessable(`no field ${String(id)} here`),
  );
}

function nextLink(origin: string, url: URL, after: string): string {
  const next = new URL(origin + url.pathname);
  for (const [k, v] of url.searchParams)
    if (k !== "after" && k !== "before") next.searchParams.append(k, v);
  next.searchParams.set("after", after);
  return "<" + next.toString() + '>; rel="next"';
}

// ---- routes ----

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2 */
async function getProjects(
  call: RestCall,
  kind: OwnerKind,
  owner: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const origin = originOf(call.env, call.url);
  const r = reads(call.env.directory);
  const [account] = await rows<{ id: number; type: "User" | "Organization" }>(
    r,
    {
      sql: "SELECT id, type FROM accounts WHERE login_lc = ?",
      params: [owner.toLowerCase()],
    },
  );
  if (
    account === undefined ||
    (kind === "orgs") !== (account.type === "Organization")
  )
    return notFound();
  if (call.url.searchParams.get("before") !== null)
    return unprocessable("before isn't served: page with after");
  const perPage = perPageOf(call.url);
  const raw = call.url.searchParams.get("after");
  const after = raw === null || raw === "" ? undefined : listAfter(raw);
  if (after === "older")
    return unprocessable(
      "after is a cursor from an older list of projects: start again without it",
    );
  if (after === "invalid") return unprocessable("after isn't a valid cursor");
  const q = call.url.searchParams.get("q") ?? "";
  // Open and closed together, newest number first, as GitHub lists them.
  const page = await listedProjects(
    r,
    { owner: account.id },
    await seenBy(call, caller, account.id),
    {
      query: q,
      closed: undefined,
      sort: NEWEST_NUMBER,
      first: perPage,
      after,
    },
  );
  return json(
    page.projects.map((x) => listedShape(origin, x)),
    200,
    page.next !== undefined
      ? { Link: nextLink(origin, call.url, listCursor(page.next)) }
      : {},
  );
}

/**
 * Which private Projects an owner's list shows the caller: its people's (anyone not outside its
 * Tenant, on the caller's seal: one call), and a person's own on a full credential without asking.
 * A fine-grained token stands outside its person's own Tenant (GitHub has no user permission for
 * Projects), so it asks too. A stranger and a job see the public ones alone.
 */
async function seenBy(
  call: RestCall,
  caller: RestCaller,
  ownerId: number,
): Promise<ProjectsSeen> {
  const p = caller.principal;
  if (p === undefined) return { viewerId: undefined, insideOf: undefined };
  const viewerId = p.kind === "user" && p.token === null ? p.id : undefined;
  if (viewerId === ownerId) return { viewerId, insideOf: undefined };
  const { standing } = await TenantClient.standing(
    { TenantDomain: call.env.TenantDomain, token: caller.seal },
    { tenantId: ownerId },
  );
  return { viewerId, insideOf: standing === "outside" ? undefined : ownerId };
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number */
async function getProject(
  call: RestCall,
  path: ProjectPath,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const found = await located(call, path);
  const view = await ProjectsClient.get(access(call, caller), found.id);
  return json(projectShape(originOf(call.env, call.url), view.project));
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number/fields */
async function getFields(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const found = await located(call, path);
  const { project, fields } = await ProjectsClient.fields(
    access(call, caller),
    found.id,
  );
  const origin = originOf(call.env, call.url);
  return json(fields.map((f) => fieldShape(origin, project, f, Date.now())));
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number/fields/:field_id */
async function getField(
  call: RestCall,
  path: ProjectPath,
  rawId: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const found = await located(call, path);
  const { project, field } = await ProjectsClient.field(
    access(call, caller),
    found.id,
    numberOf(rawId),
  );
  return json(
    fieldShape(originOf(call.env, call.url), project, field, Date.now()),
  );
}

const COLORS = new Set([
  "BLUE",
  "GRAY",
  "GREEN",
  "ORANGE",
  "PINK",
  "PURPLE",
  "RED",
  "YELLOW",
]);

/** A property of a body's object, as what it is: unknown until checked. */
const prop = (o: object, k: string): unknown =>
  (o as Record<string, unknown>)[k];

/** A value that may be GitHub's `{raw, html}` or a plain string (its docs show both). */
const textOf = (v: unknown, name: string): string => {
  if (typeof v === "string") return v;
  if (typeof v === "object" && v !== null && typeof prop(v, "raw") === "string")
    return String(prop(v, "raw"));
  return v === undefined || v === null
    ? ""
    : unprocessable(name + " must be a string");
};

/** POST …/fields's body, GitHub's four kinds (less issue fields), as the Project takes it. */
function fieldCreateOf(b: Record<string, unknown>): Projects.FieldCreate {
  if (b["issue_field_id"] !== undefined)
    return unprocessable("issue fields aren't served on githost");
  const name = b["name"];
  if (typeof name !== "string") return unprocessable("name is required");
  const t = b["data_type"];
  switch (t) {
    case "text":
    case "number":
    case "date":
      return {
        name,
        dataType: t.toUpperCase() as "TEXT" | "NUMBER" | "DATE",
        options: [],
        iteration: null,
      };
    case "single_select": {
      const opts = b["single_select_options"];
      if (!Array.isArray(opts))
        return unprocessable("single_select_options is required");
      return {
        name,
        dataType: "SINGLE_SELECT",
        options: opts.map((o: unknown) => {
          if (typeof o !== "object" || o === null)
            return unprocessable("each option must be an object");
          const color = prop(o, "color") ?? "GRAY";
          if (typeof color !== "string" || !COLORS.has(color))
            return unprocessable(
              "an option's color must be one of " + [...COLORS].join(", "),
            );
          return {
            id: null,
            name: textOf(prop(o, "name"), "an option's name"),
            color: color as Projects.OptionColor,
            description: textOf(
              prop(o, "description"),
              "an option's description",
            ),
          };
        }),
        iteration: null,
      };
    }
    case "iteration": {
      const c = b["iteration_configuration"];
      if (typeof c !== "object" || c === null)
        return unprocessable("iteration_configuration is required");
      const startDate = prop(c, "start_date");
      const duration = prop(c, "duration");
      const its: unknown = prop(c, "iterations") ?? [];
      if (
        typeof startDate !== "string" ||
        typeof duration !== "number" ||
        !Array.isArray(its)
      )
        return unprocessable(
          "iteration_configuration needs start_date and duration",
        );
      return {
        name,
        dataType: "ITERATION",
        options: [],
        iteration: {
          startDate,
          duration,
          iterations: its.map((it: unknown) => {
            if (typeof it !== "object" || it === null)
              return unprocessable("each iteration must be an object");
            const s = prop(it, "start_date");
            const d = prop(it, "duration");
            if (typeof s !== "string" || typeof d !== "number")
              return unprocessable(
                "an iteration needs start_date and duration",
              );
            return {
              id: null,
              title: textOf(prop(it, "title"), "an iteration's title"),
              startDate: s,
              duration: d,
            };
          }),
        },
      };
    }
    default:
      return unprocessable(
        "data_type must be text, number, date, single_select or iteration",
      );
  }
}

/** @route POST /api/v3/{orgs,users}/:owner/projectsV2/:project_number/fields */
async function postField(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const create = fieldCreateOf(await bodyOf(call.request));
  const found = await located(call, path);
  const { project, field } = await ProjectsClient.createField(
    access(call, caller),
    found.id,
    create,
  );
  return json(
    fieldShape(originOf(call.env, call.url), project, field, Date.now()),
    201,
  );
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number/items */
async function getItems(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  if (call.url.searchParams.get("before") !== null)
    return unprocessable("before isn't served: page with after");
  // Of GitHub's filters, `q` takes only is:archived (the archived items) and -is:archived (the
  // rest, as with no q); a view's own filter is read through its items (…/views/:n/items).
  const q = (call.url.searchParams.get("q") ?? "").trim().toLowerCase();
  const archived =
    q === "is:archived"
      ? "yes"
      : q === "" || q === "-is:archived"
        ? "no"
        : null;
  if (archived === null)
    return unprocessable(
      "q takes is:archived or -is:archived; for any other filter, read a view's items (…/views/:view_number/items)",
    );
  const asked = fieldIdsOf(call.url);
  const found = await located(call, path);
  const {
    project,
    fields: all,
    page,
  } = await ProjectsClient.items(access(call, caller), found.id, {
    archived,
    first: perPageOf(call.url),
    after: call.url.searchParams.get("after") ?? undefined,
    texts: true,
  });
  const texts = await ProjectsClient.texts(
    access(call, caller),
    found.id,
    page.rows,
  );
  const origin = originOf(call.env, call.url);
  const shown = shownFields(all, asked);
  return json(
    page.rows.map((i) => itemShape(origin, project, i, shown, texts)),
    200,
    page.after === null ? {} : { Link: nextLink(origin, call.url, page.after) },
  );
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number/items/:item_id */
async function getItem(
  call: RestCall,
  path: ProjectPath,
  rawId: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const asked = fieldIdsOf(call.url);
  const found = await located(call, path);
  const { project, fields, item } = await ProjectsClient.item(
    access(call, caller),
    found.id,
    numberOf(rawId),
  );
  const texts = await ProjectsClient.texts(access(call, caller), found.id, [
    item,
  ]);
  return json(
    itemShape(
      originOf(call.env, call.url),
      project,
      item,
      shownFields(fields, asked),
      texts,
    ),
  );
}

/**
 * POST …/items's body: `type`, and the issue by its `id` or by `owner`, `repo` and `number`. Adding it
 * asks its repository as the caller, so an issue they can't read and one that isn't there answer alike.
 */
async function itemAddOf(
  call: RestCall,
  b: Record<string, unknown>,
): Promise<Projects.ItemAdd> {
  const type = b["type"];
  if (type !== "Issue" && type !== "PullRequest")
    return unprocessable("type must be Issue or PullRequest");
  const id = b["id"];
  if (id !== undefined) {
    const named = typeof id === "number" ? issueOf(id) : undefined;
    if (named === undefined)
      return unprocessable(
        "id is the issue's id, as its JSON gives it, and not its number",
      );
    const [at] = await rows<{ id: number; owner: string; name: string }>(
      reads(call.env.directory),
      {
        sql:
          "SELECT r.id, a.login AS owner, r.name FROM repos r JOIN accounts a ON a.id = r.owner_id " +
          "WHERE r.id = ? AND r.state = 'ready'",
        params: [named.repoId],
      },
    );
    if (at === undefined) return notFound();
    return {
      repoId: at.id,
      owner: at.owner,
      repo: at.name,
      number: named.number,
    };
  }
  const owner = b["owner"];
  const repo = b["repo"];
  const number = b["number"];
  if (
    typeof owner !== "string" ||
    typeof repo !== "string" ||
    typeof number !== "number"
  )
    return unprocessable("give the issue's id, or its owner, repo and number");
  const [row] = await rows<{ id: number; owner: string; name: string }>(
    reads(call.env.directory),
    {
      sql:
        "SELECT r.id, a.login AS owner, r.name FROM repos r JOIN accounts a ON a.id = r.owner_id " +
        "WHERE a.login_lc = ? AND r.name_lc = ? AND r.state = 'ready'",
      params: [owner.toLowerCase(), repo.toLowerCase()],
    },
  );
  if (row === undefined) return notFound();
  return { repoId: row.id, owner: row.owner, repo: row.name, number };
}

/** @route POST /api/v3/{orgs,users}/:owner/projectsV2/:project_number/items */
async function postItem(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const add = await itemAddOf(call, await bodyOf(call.request));
  const found = await located(call, path);
  const { project, item } = await ProjectsClient.addItem(
    access(call, caller),
    found.id,
    add,
  );
  const texts = await ProjectsClient.texts(access(call, caller), found.id, [
    item,
  ]);
  return json(
    itemShape(originOf(call.env, call.url), project, item, undefined, texts),
    201,
  );
}

/** PATCH …/items/:id's body: `fields: [{id, value}]`, each value read by its field's kind. */
function itemPatchOf(b: Record<string, unknown>): Projects.ItemPatch {
  const fields = b["fields"];
  if (!Array.isArray(fields)) return unprocessable("fields is required");
  return {
    values: fields.map((f: unknown) => {
      if (typeof f !== "object" || f === null)
        return unprocessable("each field must be an object");
      const id = prop(f, "id");
      const value: unknown = prop(f, "value");
      if (typeof id !== "number")
        return unprocessable("each field needs its id");
      if (value === null) return { fieldId: id, value: null };
      if (typeof value !== "string" && typeof value !== "number")
        return unprocessable("a value is a string, a number or null");
      return { fieldId: id, value: { raw: value } };
    }),
    named: [],
    archived: null,
    draft: null,
    position: null,
    expect: null,
  };
}

/** @route PATCH /api/v3/{orgs,users}/:owner/projectsV2/:project_number/items/:item_id */
async function patchItem(
  call: RestCall,
  path: ProjectPath,
  rawId: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const p = itemPatchOf(await bodyOf(call.request));
  const found = await located(call, path);
  const { project, fields, item } = ProjectsClient.changed(
    await ProjectsClient.patchItem(
      access(call, caller),
      found.id,
      numberOf(rawId),
      p,
    ),
  );
  const texts = await ProjectsClient.texts(access(call, caller), found.id, [
    item,
  ]);
  return json(
    itemShape(
      originOf(call.env, call.url),
      project,
      item,
      shownFields(
        fields,
        p.values.map((v) => v.fieldId),
      ),
      texts,
    ),
  );
}

/** @route DELETE /api/v3/{orgs,users}/:owner/projectsV2/:project_number/items/:item_id */
async function deleteItem(
  call: RestCall,
  path: ProjectPath,
  rawId: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const found = await located(call, path);
  await ProjectsClient.deleteItem(
    access(call, caller),
    found.id,
    numberOf(rawId),
  );
  return new Response(null, { status: 204 });
}

/** @route POST /api/v3/orgs/:org/projectsV2/:project_number/drafts (and /user/:user_id/…) */
async function postDraft(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const b = await bodyOf(call.request);
  const title = b["title"];
  const body = b["body"] ?? "";
  if (typeof title !== "string" || typeof body !== "string")
    return unprocessable("title is required, and body is a string");
  const found = await located(call, path);
  const { project, item } = await ProjectsClient.addDraft(
    access(call, caller),
    found.id,
    {
      title,
      body,
    },
  );
  return json(
    itemShape(
      originOf(call.env, call.url),
      project,
      item,
      undefined,
      new Map(),
    ),
    201,
  );
}

// ---- views ----

/** A view as GitHub's REST gives it, with githost's own settings beside (absent on GitHub's). */
function viewShape(
  origin: string,
  p: Projects.ProjectVal,
  v: Projects.ViewVal,
) {
  const owner =
    (p.ownerType === "Organization" ? "/orgs/" : "/users/") +
    encodeURIComponent(p.ownerLogin);
  return {
    id: v.viewId,
    number: v.number,
    name: v.name,
    layout: v.layout,
    node_id: projectNodeId("ProjectV2View", p.id, v.number),
    project_url: projectUrl(origin, p),
    html_url:
      origin +
      owner +
      "/projects/" +
      String(p.number) +
      "/views/" +
      String(v.number),
    creator: person(origin, v.creator),
    created_at: iso(v.createdAt),
    updated_at: iso(v.updatedAt),
    filter: v.filter,
    visible_fields: v.visibleFields,
    sort_by: v.sortBy.map((x) => [x.fieldId, x.direction]),
    group_by: v.groupBy,
    vertical_group_by: v.verticalGroupBy,
    // githost's own (GitHub keeps them, unseen by its API).
    slice_by: v.sliceBy,
    field_sums: { fields: v.fieldSums.fields, count: v.fieldSums.count },
    roadmap: {
      start_field: v.roadmap.startField,
      target_field: v.roadmap.targetField,
      zoom: v.roadmap.zoom,
      markers: v.roadmap.markers.map((m) =>
        m.kind === "milestone"
          ? { kind: m.kind }
          : { kind: m.kind, field: m.fieldId },
      ),
    },
    columns: { limits: v.columns.limits, hidden: v.columns.hidden },
  };
}

const fieldIdList = (v: unknown, name: string): number[] => {
  if (!Array.isArray(v))
    return unprocessable(name + " must be a list of field ids");
  return v.map((x: unknown) =>
    typeof x === "number" && Number.isSafeInteger(x) && x > 0
      ? x
      : unprocessable(name + " must be a list of field ids"),
  );
};

type Body = Record<string, unknown>;

const has = (b: Body, k: string): boolean =>
  Object.hasOwn(b, k) && b[k] !== undefined;

function layoutIn(v: unknown): Projects.ViewLayout {
  return v === "table" || v === "board" || v === "roadmap"
    ? v
    : unprocessable("layout must be one of table, board, roadmap");
}

function filterIn(v: unknown): string | null {
  if (v === null || typeof v === "string") return v;
  return unprocessable("filter must be a string");
}

function sortByIn(v: unknown): Projects.ViewSort[] {
  if (!Array.isArray(v)) return unprocessable("sort_by must be a list");
  return v.map((pair: unknown): Projects.ViewSort => {
    if (!Array.isArray(pair) || pair.length !== 2)
      return unprocessable("each sort_by entry is [field_id, direction]");
    const fieldId: unknown = pair[0];
    const direction: unknown = pair[1];
    if (direction !== "asc" && direction !== "desc")
      return unprocessable("a sort direction is asc or desc");
    return { fieldId: fieldIdList([fieldId], "sort_by")[0] ?? 0, direction };
  });
}

const isBody = (v: unknown): v is Body =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function sliceIn(v: unknown): number | null {
  return v === null ? null : (fieldIdList([v], "slice_by")[0] ?? 0);
}

/** viewShape's field_sums, read back: {fields, count}. */
function sumsIn(v: unknown): Projects.FieldSums {
  if (!isBody(v)) return unprocessable("field_sums is {fields, count}");
  const count = v["count"] ?? false;
  if (typeof count !== "boolean")
    return unprocessable("field_sums.count is true or false");
  return { fields: fieldIdList(v["fields"] ?? [], "field_sums.fields"), count };
}

/** viewShape's roadmap, read back: {start_field, target_field, zoom, markers: [{kind, field?}]}. */
function roadmapIn(v: unknown): Projects.RoadmapSettings {
  if (!isBody(v))
    return unprocessable(
      "roadmap is {start_field, target_field, zoom, markers}",
    );
  const date = (k: string): number | null =>
    v[k] === undefined || v[k] === null
      ? null
      : (fieldIdList([v[k]], "roadmap." + k)[0] ?? 0);
  const zoom = v["zoom"] ?? "month";
  if (zoom !== "month" && zoom !== "quarter" && zoom !== "year")
    return unprocessable("roadmap.zoom is month, quarter or year");
  const markers = v["markers"] ?? [];
  if (!Array.isArray(markers))
    return unprocessable("roadmap.markers must be a list");
  return {
    startField: date("start_field"),
    targetField: date("target_field"),
    zoom,
    markers: markers.map((m: unknown): Projects.RoadmapMarker => {
      if (!isBody(m)) return unprocessable("a marker is {kind, field?}");
      if (m["kind"] === "milestone") return { kind: "milestone" };
      if (m["kind"] === "iteration" || m["kind"] === "date")
        return {
          kind: m["kind"],
          fieldId: fieldIdList([m["field"]], "roadmap.markers.field")[0] ?? 0,
        };
      return unprocessable("a marker's kind is iteration, milestone or date");
    }),
  };
}

/** viewShape's columns, read back: {limits: {option: n}, hidden: [option]}. */
function columnsIn(v: unknown): Projects.ColumnSettings {
  if (!isBody(v)) return unprocessable("columns is {limits, hidden}");
  const limits = v["limits"] ?? {};
  const hidden = v["hidden"] ?? [];
  if (!isBody(limits) || !Array.isArray(hidden))
    return unprocessable("columns is {limits: {option: n}, hidden: [option]}");
  return {
    limits: Object.fromEntries(
      Object.entries(limits).map(([k, n]) => [
        k,
        typeof n === "number"
          ? n
          : unprocessable("a column's limit is a number"),
      ]),
    ),
    hidden: hidden.map((h: unknown) =>
      typeof h === "string"
        ? h
        : unprocessable("columns.hidden lists option ids"),
    ),
  };
}

/**
 * GitHub's view body: {name, layout, filter?, visible_fields?, sort_by?, group_by?,
 * vertical_group_by?}, and githost's own settings as viewShape gives them (slice_by, field_sums,
 * roadmap, columns), so a view read is a view that can be made again.
 */
function viewCreateOf(b: Body): Projects.ViewCreate {
  const name = b["name"];
  if (typeof name !== "string") return unprocessable("name is required");
  return {
    name,
    layout: layoutIn(b["layout"]),
    filter: has(b, "filter") ? filterIn(b["filter"]) : null,
    visibleFields: has(b, "visible_fields")
      ? fieldIdList(b["visible_fields"], "visible_fields")
      : null,
    sortBy: has(b, "sort_by") ? sortByIn(b["sort_by"]) : [],
    groupBy: has(b, "group_by") ? fieldIdList(b["group_by"], "group_by") : [],
    verticalGroupBy: has(b, "vertical_group_by")
      ? fieldIdList(b["vertical_group_by"], "vertical_group_by")
      : [],
    sliceBy: has(b, "slice_by") ? sliceIn(b["slice_by"]) : null,
    fieldSums: has(b, "field_sums") ? sumsIn(b["field_sums"]) : null,
    roadmap: has(b, "roadmap") ? roadmapIn(b["roadmap"]) : null,
    columns: has(b, "columns") ? columnsIn(b["columns"]) : null,
  };
}

/**
 * PATCH …/views/:view_number, githost's (GitHub's REST makes views and changes none): the create's
 * body, each key optional, absent leaving it; `slice_by: null` clears the slice, and `after` places
 * the view after another (its number), or first for null.
 */
function viewPatchOf(b: Body): Projects.ViewPatch {
  const name = b["name"];
  if (has(b, "name") && typeof name !== "string")
    return unprocessable("name must be a string");
  const after = b["after"];
  return {
    name: typeof name === "string" ? name : null,
    layout: has(b, "layout") ? layoutIn(b["layout"]) : null,
    // GitHub's updateProjectV2View: "" clears the filter.
    filter: has(b, "filter") ? (filterIn(b["filter"]) ?? "") : null,
    visibleFields: has(b, "visible_fields")
      ? fieldIdList(b["visible_fields"], "visible_fields")
      : null,
    sortBy: has(b, "sort_by") ? sortByIn(b["sort_by"]) : null,
    groupBy: has(b, "group_by") ? fieldIdList(b["group_by"], "group_by") : null,
    verticalGroupBy: has(b, "vertical_group_by")
      ? fieldIdList(b["vertical_group_by"], "vertical_group_by")
      : null,
    sliceBy: has(b, "slice_by") ? { field: sliceIn(b["slice_by"]) } : null,
    fieldSums: has(b, "field_sums") ? sumsIn(b["field_sums"]) : null,
    roadmap: has(b, "roadmap") ? roadmapIn(b["roadmap"]) : null,
    columns: has(b, "columns") ? columnsIn(b["columns"]) : null,
    after: has(b, "after")
      ? {
          viewNumber:
            after === null ? null : (fieldIdList([after], "after")[0] ?? 0),
        }
      : null,
  };
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number/views */
async function getViews(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const found = await located(call, path);
  const { project, views } = await ProjectsClient.views(
    access(call, caller),
    found.id,
  );
  const origin = originOf(call.env, call.url);
  return json(views.map((v) => viewShape(origin, project, v)));
}

/** @route GET, PATCH, DELETE /api/v3/{orgs,users}/:owner/projectsV2/:project_number/views/:view_number */
async function oneView(
  call: RestCall,
  path: ProjectPath,
  rawView: string,
): Promise<Response> {
  const m = call.request.method;
  const caller = await callerOf(call, m === "GET" ? READ_METER : WRITE_METER);
  const number = numberOf(rawView);
  const patch =
    m === "PATCH" ? viewPatchOf(await bodyOf(call.request)) : undefined;
  const found = await located(call, path);
  const a = access(call, caller);
  if (m === "DELETE") {
    await ProjectsClient.deleteView(a, found.id, number);
    return new Response(null, { status: 204 });
  }
  const { project, view } =
    patch === undefined
      ? await ProjectsClient.view(a, found.id, number)
      : await ProjectsClient.patchView(a, found.id, number, patch);
  return json(viewShape(originOf(call.env, call.url), project, view));
}

/** @route GET /api/v3/{orgs,users}/:owner/projectsV2/:project_number/views/:view_number/items */
async function getViewItems(
  call: RestCall,
  path: ProjectPath,
  rawView: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  if (call.url.searchParams.get("before") !== null)
    return unprocessable("before isn't served: page with after");
  const view = Number(rawView);
  if (!Number.isSafeInteger(view) || view < 1) return notFound();
  const asked = fieldIdsOf(call.url);
  const found = await located(call, path);
  const {
    project,
    fields: all,
    page,
  } = await ProjectsClient.viewItems(access(call, caller), found.id, view, {
    first: perPageOf(call.url),
    after: call.url.searchParams.get("after"),
    texts: true,
  });
  const texts = await ProjectsClient.texts(
    access(call, caller),
    found.id,
    page.rows,
  );
  const origin = originOf(call.env, call.url);
  const shown = shownFields(all, asked);
  return json(
    page.rows.map((i) => itemShape(origin, project, i, shown, texts)),
    200,
    page.after === null ? {} : { Link: nextLink(origin, call.url, page.after) },
  );
}

/** @route POST /api/v3/{orgs,users}/:owner/projectsV2/:project_number/views */
async function postView(call: RestCall, path: ProjectPath): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const create = viewCreateOf(await bodyOf(call.request));
  const found = await located(call, path);
  const { project, view } = await ProjectsClient.createView(
    access(call, caller),
    found.id,
    create,
  );
  return json(viewShape(originOf(call.env, call.url), project, view), 201);
}

/**
 * `/user/:user_id/projectsV2/:n/drafts` names its owner by id (GitHub's path): the login, from the
 * directory, so the Project's own lookup is the one every other route makes.
 */
async function ownerLoginOf(call: RestCall, rawId: string): Promise<string> {
  const id = /^[1-9]\d{0,15}$/.test(rawId) ? Number(rawId) : undefined;
  if (id === undefined) {
    // GitHub types it a string: a login works too.
    return rawId;
  }
  const [row] = await rows<{ login: string }>(reads(call.env.directory), {
    sql: "SELECT login FROM accounts WHERE id = ?",
    params: [id],
  });
  return row?.login ?? notFound();
}

/**
 * The dispatch for `/api/v3/{orgs,users,user}/:owner/projectsV2/…`, from its segments after
 * `/api/v3/`. Undefined when the path isn't a Project's.
 */
async function routeProjects(
  call: RestCall,
  s: readonly string[],
): Promise<Response | undefined> {
  const [root, owner, kw, rawNumber, part, rawId] = s;
  if (kw !== "projectsV2" || owner === undefined) return undefined;
  const m = call.request.method;
  const notAllowed = (): never => {
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  };
  if (root === "user") {
    // GitHub's one singular path: drafts for a person's Project.
    if (s.length !== 5 || part !== "drafts" || rawNumber === undefined)
      return undefined;
    if (m !== "POST") return notAllowed();
    return await postDraft(call, {
      kind: "users",
      owner: await ownerLoginOf(call, owner),
      number: numberOf(rawNumber),
    });
  }
  if (root !== "orgs" && root !== "users") return undefined;
  if (s.length === 3)
    return m === "GET" ? await getProjects(call, root, owner) : notAllowed();
  if (rawNumber === undefined) return undefined;
  const path: ProjectPath = { kind: root, owner, number: numberOf(rawNumber) };
  if (s.length === 4)
    return m === "GET" ? await getProject(call, path) : notAllowed();
  if (s.length === 5 && part === "fields")
    return m === "GET"
      ? await getFields(call, path)
      : m === "POST"
        ? await postField(call, path)
        : notAllowed();
  if (s.length === 6 && part === "fields" && rawId !== undefined)
    return m === "GET" ? await getField(call, path, rawId) : notAllowed();
  if (s.length === 5 && part === "items")
    return m === "GET"
      ? await getItems(call, path)
      : m === "POST"
        ? await postItem(call, path)
        : notAllowed();
  if (s.length === 6 && part === "items" && rawId !== undefined)
    return m === "GET"
      ? await getItem(call, path, rawId)
      : m === "PATCH"
        ? await patchItem(call, path, rawId)
        : m === "DELETE"
          ? await deleteItem(call, path, rawId)
          : notAllowed();
  if (
    s.length === 7 &&
    part === "views" &&
    rawId !== undefined &&
    s[6] === "items"
  )
    return m === "GET" ? await getViewItems(call, path, rawId) : notAllowed();
  // GitHub names a person's Project's owner by id on its views path (`/users/{user_id}`); a login
  // works too, and costs no read.
  const viewsPath = async (): Promise<ProjectPath> =>
    root === "users"
      ? { ...path, owner: await ownerLoginOf(call, owner) }
      : path;
  if (s.length === 5 && part === "views")
    return m === "POST"
      ? await postView(call, await viewsPath())
      : m === "GET"
        ? await getViews(call, await viewsPath())
        : notAllowed();
  if (s.length === 6 && part === "views" && rawId !== undefined)
    return m === "GET" || m === "PATCH" || m === "DELETE"
      ? await oneView(call, await viewsPath(), rawId)
      : notAllowed();
  if (s.length === 5 && part === "drafts" && root === "orgs")
    return m === "POST" ? await postDraft(call, path) : notAllowed();
  return undefined;
}

export {
  BOUNDS,
  fieldShape,
  itemShape,
  projectShape,
  routeProjects,
  viewShape,
};
