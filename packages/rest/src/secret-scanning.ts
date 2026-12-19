// Secret scanning's push protection bypass (docs/api/v3.md): GitHub's
// `POST /repos/{owner}/{repo}/secret-scanning/push-protection-bypasses {reason, placeholder_id}`. The Repo decides
// it on the caller's seal: only the pusher whose refused push named the placeholder may take it.
import { repoByName } from "@githost/directory/read";
import { createBypass } from "@githost/repo/secret-scanning-client";
import type * as SecretScanning from "@githost/repo/secret-scanning";
import type { Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = { createPushProtectionBypass: 2 } as const;

/** The bypass, as GitHub answers it: `{reason, expire_at, token_type}`. 2 calls. */
export async function createPushProtectionBypass(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<SecretScanning.Taken> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return await createBypass(deps.collab, d.id, {
    reason: b["reason"],
    placeholder_id: b["placeholder_id"],
  });
}
