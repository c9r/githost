// A pull request's code as REST v3 gives it, from repo's code reads with the pull's own sides
// (RepoService /code/:action with `pull`, no base or head: its head against its base). The Repo
// object decides who may read (pulls and contents; others not found) and fixes the caps, so no
// caller can widen them.
//
// The text (GET /pulls/:n with `Accept: application/vnd.github[.v3].diff` or `.patch`): the
// engine writes merge-base..head as one `git diff`, or base..head as `git format-patch`, at most
// 300 files and 3 MiB, past either GitHub's 406; the body streams through and nothing here holds it.
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type { CodeBytes } from "@githost/repo/packs";
import type { Deps } from "./deps.ts";

/** Each function's subrequests at most. */
export const BOUNDS = { pullText: 1 } as const;

/** GitHub's caps on a pull request as text, which Repo fixes (code-ops planRawdiff). */
export const TEXT_MAX_FILES = 300;
export const TEXT_MAX_BYTES = 3 << 20;

/** Whether repo's bytes are this runtime's stream; its chunks are CodeBytes', so Uint8Array. */
function ownStream(
  bytes: CodeBytes,
): bytes is CodeBytes & ReadableStream<Uint8Array> {
  return bytes instanceof ReadableStream;
}

/** repo's bytes as a Response body: the runtime's own stream as it is, else read through. */
export function streamOf(bytes: CodeBytes): ReadableStream<Uint8Array> {
  if (ownStream(bytes)) return bytes;
  const reader = bytes.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const r = await reader.read();
      if (r.done || r.value === undefined) ctl.close();
      else ctl.enqueue(r.value);
    },
    cancel: (why) => reader.cancel(why),
  });
}

/** The text format a request's Accept asks for (GitHub's media types), or undefined for JSON. */
export function textFormatOf(
  accept: string | null,
): "diff" | "patch" | undefined {
  const m = /application\/vnd\.github(?:\.v3)?\.(diff|patch)\b/.exec(
    accept ?? "",
  );
  const format = m?.[1];
  return format === "diff" || format === "patch" ? format : undefined;
}

/** The pull request as text: its bytes as they come (the runtime's stream), never held here. 1 call. */
export async function pullText(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  format: "diff" | "patch",
): Promise<CodeBytes | null> {
  const got = await codeClient.stream(await deps.code(), {
    repo: { owner, name },
    action: "rawdiff",
    params: { format },
    pull: number,
  });
  // `auth` is the code service's to a signed-out caller of a private or missing repository: 404, as on GitHub.
  if ("refused" in got)
    throw got.refused === "forbidden"
      ? new HttpError({ status: 403, type: "forbidden", message: got.message })
      : new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  if (!got.ok) {
    const v = got.value;
    if (got.status === 406) {
      const files =
        "files" in v && typeof v["files"] === "number" ? v["files"] : 0;
      throw new HttpError({
        status: 406,
        type: "too_large",
        message:
          files > TEXT_MAX_FILES
            ? "Sorry, the diff exceeded the maximum number of files (" +
              String(TEXT_MAX_FILES) +
              "). Consider using 'List pull requests files' API or locally cloning the repository instead."
            : "Sorry, the diff exceeded the maximum number of bytes (" +
              String(TEXT_MAX_BYTES) +
              "). Consider using 'List pull requests files' API or locally cloning the repository instead.",
      });
    }
    throw new HttpError({
      status: got.status === 404 ? 404 : got.status,
      type: got.status === 404 ? "not-found" : "unavailable",
      message: "error" in v ? v.error : v.message,
    });
  }
  return got.body;
}
