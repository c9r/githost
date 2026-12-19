// The secret-scanning aspect's typed client (backend-client): one function per route in secret-scanning-routes.ts,
// each one call to the repository's object `r<repoId>` on the caller's seal.
import { pathSegment as seg } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as SecretScanning from "./secret-scanning.ts";

/** A placeholder as its pusher sees it on the unblock page. */
interface Placeholder {
  readonly placeholder_id: string;
  readonly token_type: string;
  readonly token_type_display_name: string;
  readonly commit: string | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly reason: SecretScanning.Reason | null;
  readonly expire_at: string | null;
}

/** `POST /secret-scanning/push-protection-bypasses`: the pusher takes a placeholder's bypass. */
async function createBypass(
  access: CollabAccess,
  repoId: number,
  body: { readonly reason: unknown; readonly placeholder_id: unknown },
): Promise<SecretScanning.Taken> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/secret-scanning/push-protection-bypasses",
      body,
    )
  ).json<SecretScanning.Taken>();
}

/** `GET /secret-scanning/unblock-secret/:placeholder`: one placeholder, to its pusher alone. */
async function getPlaceholder(
  access: CollabAccess,
  repoId: number,
  placeholder: string,
): Promise<Placeholder> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/secret-scanning/unblock-secret/" + seg(placeholder),
    )
  ).json<Placeholder>();
}

export type { Placeholder };
export { createBypass, getPlaceholder };
