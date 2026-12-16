// The Project Domain's typed client (backend-client): one function per route in projects-routes.ts,
// each one call to the Project's object `p<id>`, on the seal the caller passes (none for a stranger).
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import * as Projects from "./projects.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function callProject(
  access: Projects.ProjectAccess,
  projectId: number,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.ProjectDomain.getByName(Projects.projectName(projectId));
  const response = await fetchDomain(stub, "https://project.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** `POST /` (the owner's Tenant, under repo's `projects` seal). */
async function createProject(
  access: Projects.ProjectAccess,
  c: Projects.ProjectCreate,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, c.id, "POST", "/", c)
  ).json<Projects.ProjectVal>();
}

async function getProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectView> {
  return (
    await callProject(access, projectId, "GET", "/")
  ).json<Projects.ProjectView>();
}

async function patchProject(
  access: Projects.ProjectAccess,
  projectId: number,
  p: Projects.ProjectPatch,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, projectId, "PATCH", "/", p)
  ).json<Projects.ProjectVal>();
}

async function deleteProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, projectId, "DELETE", "/")
  ).json<Projects.ProjectVal>();
}

async function linkRepo(
  access: Projects.ProjectAccess,
  projectId: number,
  repoId: number,
  linked: boolean,
): Promise<void> {
  await (
    await callProject(
      access,
      projectId,
      linked ? "PUT" : "DELETE",
      "/links/" + seg(repoId),
      linked ? {} : undefined,
    )
  ).text();
}

async function listFields(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.Framed> {
  return (
    await callProject(access, projectId, "GET", "/fields")
  ).json<Projects.Framed>();
}

async function getField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "GET", "/fields/" + seg(fieldId))
  ).json<Projects.FramedField>();
}

async function createField(
  access: Projects.ProjectAccess,
  projectId: number,
  f: Projects.FieldCreate,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "POST", "/fields", f)
  ).json<Projects.FramedField>();
}

async function patchField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
  p: Projects.FieldPatch,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "PATCH", "/fields/" + seg(fieldId), p)
  ).json<Projects.FramedField>();
}

async function deleteField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "DELETE", "/fields/" + seg(fieldId))
  ).json<Projects.FramedField>();
}

async function listItems(
  access: Projects.ProjectAccess,
  projectId: number,
  q: {
    readonly archived: Projects.Archived;
    readonly first: number;
    readonly after: string | undefined;
  },
): Promise<Projects.FramedItems> {
  const params = new URLSearchParams({
    archived: q.archived,
    first: String(q.first),
  });
  if (q.after !== undefined) params.set("after", q.after);
  return (
    await callProject(access, projectId, "GET", "/items?" + params.toString())
  ).json<Projects.FramedItems>();
}

async function getItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "GET", "/items/" + seg(itemId))
  ).json<Projects.FramedItem>();
}

async function addItem(
  access: Projects.ProjectAccess,
  projectId: number,
  add: Projects.ItemAdd,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "POST", "/items", add)
  ).json<Projects.FramedItem>();
}

async function addDraft(
  access: Projects.ProjectAccess,
  projectId: number,
  d: Projects.DraftAdd,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "POST", "/drafts", d)
  ).json<Projects.FramedItem>();
}

async function patchItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  p: Projects.ItemPatch,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "PATCH", "/items/" + seg(itemId), p)
  ).json<Projects.FramedItem>();
}

async function moveItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  after: number | undefined,
): Promise<Projects.FramedItem> {
  return (
    await callProject(
      access,
      projectId,
      "PUT",
      "/items/" + seg(itemId) + "/position",
      { after: after ?? null },
    )
  ).json<Projects.FramedItem>();
}

async function deleteItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
): Promise<void> {
  await (
    await callProject(access, projectId, "DELETE", "/items/" + seg(itemId))
  ).text();
}

export {
  addDraft,
  addItem,
  createField,
  createProject as create,
  deleteField,
  deleteItem,
  deleteProject as remove,
  getField as field,
  getItem as item,
  getProject as get,
  linkRepo,
  listFields as fields,
  listItems as items,
  moveItem,
  patchField,
  patchItem,
  patchProject as patch,
};
