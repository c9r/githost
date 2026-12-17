// The codespaces aspect's typed client (backend-client): one function a route, each one call to the keys
// object of a level. Repo calls a repository's on its own `codespaces` claim; api calls an account's on
// auth's `codespaces` claim for that account, and a start's read on its own `codespaces-start`.
import {
  type DomainResponse,
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as Codespaces from "./codespaces.ts";

interface Access {
  readonly KeysDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

async function call(
  access: Access,
  scope: Codespaces.Scope,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.KeysDomain.getByName(Codespaces.scopeName(scope)),
    "https://keys.local/codespaces" + path,
    {
      method,
      headers: {
        ...formatAuthorization(access.token),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

const secretPath = (name: string): string =>
  "/secrets/" + encodeURIComponent(name);
const page = (limit: number, offset: number): string =>
  "?limit=" + String(limit) + "&offset=" + String(offset);

const publicKey = async (
  access: Access,
  scope: Codespaces.Scope,
): Promise<Codespaces.PublicKey> =>
  (
    await call(access, scope, "GET", "/public-key")
  ).json<Codespaces.PublicKey>();

const list = async (
  access: Access,
  scope: Codespaces.Scope,
  limit: number,
  offset: number,
): Promise<Codespaces.Secrets> =>
  (
    await call(access, scope, "GET", "/secrets" + page(limit, offset))
  ).json<Codespaces.Secrets>();

const get = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
): Promise<Codespaces.SecretVal> =>
  (
    await call(access, scope, "GET", secretPath(name))
  ).json<Codespaces.SecretVal>();

const put = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  body: Codespaces.PutBody,
): Promise<Codespaces.PutAnswer> =>
  (
    await call(access, scope, "PUT", secretPath(name), body)
  ).json<Codespaces.PutAnswer>();

async function remove(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
): Promise<void> {
  await call(access, scope, "DELETE", secretPath(name));
}

const selected = async (
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  limit: number,
  offset: number,
): Promise<Codespaces.Selected> =>
  (
    await call(
      access,
      scope,
      "GET",
      secretPath(name) + "/repositories" + page(limit, offset),
    )
  ).json<Codespaces.Selected>();

async function setSelected(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  repoIds: readonly number[],
): Promise<void> {
  await call(access, scope, "PUT", secretPath(name) + "/repositories", {
    repoIds,
  });
}

async function addSelected(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  repoId: number,
): Promise<void> {
  await call(
    access,
    scope,
    "PUT",
    secretPath(name) + "/repositories/" + String(repoId),
  );
}

async function removeSelected(
  access: Access,
  scope: Codespaces.Scope,
  name: string,
  repoId: number,
): Promise<void> {
  await call(
    access,
    scope,
    "DELETE",
    secretPath(name) + "/repositories/" + String(repoId),
  );
}

/** A start's read at one level: what applies in the query's repository. */
const forStart = async (
  access: Access,
  scope: Codespaces.Scope,
  query: Codespaces.StartQuery,
): Promise<Codespaces.StartAnswer> =>
  (
    await call(access, scope, "POST", "/start", query)
  ).json<Codespaces.StartAnswer>();

export type { Access };
export {
  addSelected,
  forStart,
  get,
  list,
  publicKey,
  put,
  remove,
  removeSelected,
  selected,
  setSelected,
};
