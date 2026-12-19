// Push protection's bypass, on the Repo object with the viewer's seal: the unblock page reads a placeholder and
// takes its bypass. Only the pusher whose push named it may; anyone else gets the Repo's 404.
import {
  createBypass,
  getPlaceholder,
  type Placeholder,
} from "@githost/repo/secret-scanning-client";
import type * as SecretScanning from "@githost/repo/secret-scanning";
import type { Services } from "../services/request";
import { onRepo } from "./collab";

export type { Placeholder };

/** GitHub's reasons, as its unblock page words them. */
export const REASON_WORDS: Readonly<Record<SecretScanning.Reason, string>> = {
  used_in_tests: "It's used in tests",
  false_positive: "It's a false positive",
  will_fix_later: "I'll fix it later",
};

export async function readPlaceholder(
  s: Services,
  repoId: number,
  placeholder: string,
): Promise<Placeholder> {
  return await onRepo(s, "unblock read", (a) =>
    getPlaceholder(a, repoId, placeholder),
  );
}

export async function allowSecret(
  s: Services,
  repoId: number,
  placeholder: string,
  reason: string,
): Promise<SecretScanning.Taken> {
  return await onRepo(s, "unblock allow", (a) =>
    createBypass(a, repoId, { reason, placeholder_id: placeholder }),
  );
}
