// Kept tips (docs/api/archived-refs.md): every tip a force push or deletion replaces is kept for
// RESTORE_WINDOW_DAYS, and anyone who may push the branch can put it back. The ref log (a branch's
// history of tips) and the branches page (its deleted branches) offer the restore; this is what
// they share: the window, the post, and each refusal as a sentence with the next step.
import { formText } from "./form.ts";
import type * as Refs from "@githost/repo/refs";
import { longDate, refName, short } from "./format.ts";

/** How long a replaced tip is kept: the gateway's RESTORE_WINDOW_DAYS (apps/gateway/src/repo.ts),
 *  until @githost/lib carries the one constant both read. */
export const RESTORE_WINDOW_DAYS = 90;
const DAY_MS = 86_400_000;

/** A kept tip's name: refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>[-n]. */
const KEPT =
  /^refs\/archive\/(.+)\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-\d+)?$/;

/** The ref a kept tip was on, when it was replaced and until when it can be restored (ms), or null. */
export function keptTip(
  name: string,
): { ref: string; at: number; until: number } | null {
  const m = KEPT.exec(name);
  if (m === null) return null;
  const n = (i: number) => Number(m[i]);
  const at = Date.UTC(n(2), n(3) - 1, n(4), n(5), n(6), n(7));
  return { ref: `refs/${m[1]}`, at, until: at + RESTORE_WINDOW_DAYS * DAY_MS };
}

const two = (n: number): string => String(n).padStart(2, "0");

/**
 * A kept tip's name from repo's row (lib/repo/kept.ts), or from the ref log's update that kept it
 * (lib/repo/ref-log.ts): its ref, when it was replaced, and repo's seq as the suffix, which a
 * restore names it by.
 */
export function keptName(k: Pick<Refs.KeptVal, "ref" | "at" | "seq">): string {
  const d = new Date(k.at);
  const stamp =
    String(d.getUTCFullYear()) +
    two(d.getUTCMonth() + 1) +
    two(d.getUTCDate()) +
    "T" +
    two(d.getUTCHours()) +
    two(d.getUTCMinutes()) +
    two(d.getUTCSeconds()) +
    "Z";
  return `refs/archive/${k.ref.replace(/^refs\//, "")}/${stamp}-${String(k.seq)}`;
}

/** The seq a kept name carries, or null for a name this module didn't make. */
export function seqOf(name: string): number | null {
  const m = /^refs\/archive\/.+\/\d{8}T\d{6}Z-(\d+)$/.exec(name);
  return m === null ? null : Number(m[1]);
}

/** A name for a tip restored beside its branch: `<branch>-restored-<sha>`. */
export function restoredName(ref: string, sha: string): string {
  return `${ref.replace(/^refs\/(heads|tags)\//, "")}-restored-${short(sha, 7)}`;
}

/** Why a restore didn't happen, in words, and what the page offers next. */
export interface Refusal {
  status: number;
  text: string;
  /** The archive and branch name to offer restoring to a new branch (422, and 403 to a writer). */
  offer?: { archive: string; branch: string };
  /** The refusal is about the new branch's name: said beside the field, not above the form. */
  field?: boolean;
}

export type RestoreResult = { redirect: string } | { refusal: Refusal };

/**
 * The restore form's post: `archive`, `to` ("here" or "new") and `branch` (the new branch's name).
 * Success goes to the restored ref's history with a note; a refusal stays on the page, said plainly.
 * `canWrite`: whether the viewer may write the repository at all (an offer of a new branch only
 * helps someone who may push one).
 */
/** The two calls a restore makes, so a test can stand in for them without the whole client. */
// Declared here rather than picked from api.ts's Api, so this module (and its node test) doesn't
// pull the Worker client, which needs the app's workers types, into a project without them. The
// real client satisfies it.
export interface RestoreApi {
  restoreArchived(
    r: string,
    body: { archive: string; ref?: string },
  ): Promise<{ ref: string; sha: string }>;
  branchExists(r: string, branch: string): Promise<boolean>;
}

export async function restoreAction(
  api: RestoreApi,
  repo: string,
  form: FormData,
  done: (ref: string, note: string) => string,
  canWrite: boolean,
): Promise<RestoreResult> {
  const archive = formText(form, "archive");
  const kept = keptTip(archive);
  if (kept === null) return { refusal: gone(archive) };
  const toNew = formText(form, "to") === "new";
  const typed = formText(form, "branch")
    .trim()
    .replace(/^refs\/heads\//, "");
  const sha = formText(form, "sha");
  const offer = { archive, branch: restoredName(kept.ref, sha) };
  if (toNew && typed === "")
    return {
      refusal: {
        status: 422,
        text: "Name the new branch to restore this tip to.",
        offer,
        field: true,
      },
    };
  const target = toNew ? `refs/heads/${typed}` : kept.ref;
  const b = refName(target);
  try {
    const r = await api.restoreArchived(
      repo,
      toNew ? { archive, ref: target } : { archive },
    );
    return {
      redirect: done(
        r.ref,
        toNew
          ? `Restored to a new branch: ${refName(r.ref)} points at ${short(r.sha)}.`
          : formText(form, "deleted") === "1"
            ? `Restored. ${refName(r.ref)} is back, at ${short(r.sha)}.`
            : `Restored. ${refName(r.ref)} points at ${short(r.sha)} again. The tip it replaced is kept for ${RESTORE_WINDOW_DAYS} days, so this can be undone the same way.`,
      ),
    };
  } catch (e) {
    // An ApiError (lib/api.ts), read by its shape: this module stays importable without the client.
    if (
      !(e instanceof Error) ||
      typeof (e as { status?: unknown }).status !== "number"
    )
      throw e;
    const { status, body = {} } = e as Error & {
      status: number;
      body?: Record<string, unknown>;
    };
    switch (status) {
      case 403:
        return {
          refusal: {
            status: 403,
            text:
              canWrite && !toNew
                ? `Restoring a tip is a push, and you can't push to ${b}. Restore it to a new branch instead, or ask someone who can push to ${b}.`
                : `Restoring a tip is a push, and you can't push to ${b}. Someone with write access to it can restore this tip.`,
            ...(canWrite && !toNew ? { offer } : {}),
          },
        };
      case 422:
        if (toNew && /already exists/i.test(e.message)) {
          const free = await freeName(
            api,
            repo,
            typed,
            restoredName(kept.ref, sha),
          );
          return {
            refusal: {
              status: 422,
              text: `${typed} already exists, and restoring to it would replace its tip. Pick a name no branch has${free !== null ? `, such as ${free}` : ""}.`,
              offer: { archive, branch: typed },
              field: true,
            },
          };
        }
        if (typeof body["hint"] === "string" || /protect/i.test(e.message))
          return {
            refusal: {
              status: 422,
              text: `${b} is protected and its rule doesn't allow force pushes, so its tip can't be replaced. Restore this tip to a new branch, then open a pull request into ${b}.`,
              offer,
            },
          };
        return {
          refusal: {
            status: 422,
            text: `“${typed}” can't be a branch name. Pick a name without spaces, “..” or a trailing slash.`,
            offer: { archive, branch: typed },
            field: true,
          },
        };
      case 404:
        return { refusal: gone(archive) };
      case 409:
        return {
          refusal: {
            status: 409,
            text: `${b} changed while this restore was being made, so nothing was restored. Its latest update is at the top of the list; if this tip is still the one you want, restore it again.`,
          },
        };
      default:
        throw e;
    }
  }
}

/**
 * A name no branch has, to suggest after "already exists": the usual `<branch>-restored-<sha>`, or,
 * when that's the one taken, the typed name with a suffix. One call checks it; null if it's taken too.
 */
async function freeName(
  api: Pick<RestoreApi, "branchExists">,
  repo: string,
  typed: string,
  usual: string,
): Promise<string | null> {
  const name = typed === usual ? `${typed}-2` : usual;
  try {
    return (await api.branchExists(repo, name)) ? null : name;
  } catch {
    return null;
  }
}

/** A kept tip that isn't there: expired (its window is over) or never kept. */
function gone(archive: string): Refusal {
  const k = keptTip(archive);
  return {
    status: 404,
    text:
      k !== null && k.until <= Date.now()
        ? `This tip was kept until ${longDate(k.until)} and has expired, so it can't be restored. Its commits are gone unless another branch or tag still reaches them.`
        : `This tip isn't kept any more, so it can't be restored. Tips are kept for ${RESTORE_WINDOW_DAYS} days after they're replaced; the list shows the ones kept now.`,
  };
}
