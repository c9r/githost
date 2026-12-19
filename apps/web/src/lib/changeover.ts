// A changeover: while a deploy or a key rotation reaches every Worker, one that can't open a seal yet
// answers 503 with Retry-After and a `claims-*` type (lib claims.ts `changeover`, "retry shortly").
// It ends on its own within minutes, so it's never an error to show a person: a page's call waits it
// out once (lib/grant.ts), and a page still refused says githost is updating and reloads itself
// (pages/500.astro). See program projects/platform/notebooks/seal-fields-in-a-rollout.md.

import type { HttpError } from "@githost/lib/http-error";

/**
 * Whether `e` is lib's changeover answer: a 503 with a wait, for a seal of claims it can't open yet.
 * Read from its fields, not `instanceof`: an error that crossed a module boundary on its way to the
 * error page is still one.
 */
export function isChangeover(e: unknown): e is HttpError {
  if (typeof e !== "object" || e === null) return false;
  const { status, type, retryAfter } = e as Partial<
    Record<"status" | "type" | "retryAfter", unknown>
  >;
  return (
    status === 503 &&
    typeof retryAfter === "number" &&
    typeof type === "string" &&
    type.startsWith("claims-")
  );
}

/** Seconds an updating page waits before it reloads itself. */
export const UPDATING_RELOAD_S = 15;

/** On the answer to a write refused mid-deploy, before any of it was done. */
export const NOT_SAVED = "x-githost-not-saved";
