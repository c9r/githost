// Repo's `/codespaces` as a front calls it (backend-client): one function a route in REPO_CODESPACES_ROUTES,
// each one call to the repository's Repo with the caller's seal. Repo decides who may (codespaces-repo-http.ts).
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Codespaces from "./codespaces.ts";

const secretPath = (name: string): string =>
  "/codespaces/secrets/" + encodeURIComponent(name);

/** What a front sends to set one: GitHub's body as it came, and githost's `where`. */
interface Put {
  readonly encrypted_value?: string;
  readonly key_id?: string;
  readonly value?: string;
  readonly where?: unknown;
}

const publicKey = async (
  access: CollabAccess,
  repoId: number,
): Promise<Codespaces.PublicKey> =>
  (
    await callRepo(access, repoId, "GET", "/codespaces/public-key")
  ).json<Codespaces.PublicKey>();

const list = async (
  access: CollabAccess,
  repoId: number,
  limit: number,
  offset: number,
): Promise<Codespaces.Secrets> =>
  (
    await callRepo(
      access,
      repoId,
      "GET",
      "/codespaces/secrets?limit=" +
        String(limit) +
        "&offset=" +
        String(offset),
    )
  ).json<Codespaces.Secrets>();

const get = async (
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Codespaces.SecretVal> =>
  (
    await callRepo(access, repoId, "GET", secretPath(name))
  ).json<Codespaces.SecretVal>();

const put = async (
  access: CollabAccess,
  repoId: number,
  name: string,
  body: Put,
): Promise<Codespaces.PutAnswer> =>
  (
    await callRepo(access, repoId, "PUT", secretPath(name), body)
  ).json<Codespaces.PutAnswer>();

async function remove(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", secretPath(name));
}

/** As an agent's container starts, on api's `codespaces-start` claim for it: may it write here as it stands. */
const mayWrite = async (
  access: CollabAccess,
  repoId: number,
  body: { readonly ownerId: number; readonly chain: readonly number[] },
): Promise<{ readonly may: boolean }> =>
  (await callRepo(access, repoId, "POST", "/codespaces/may-write", body)).json<{
    readonly may: boolean;
  }>();

export type { Put };
export { get, list, mayWrite, publicKey, put, remove };
