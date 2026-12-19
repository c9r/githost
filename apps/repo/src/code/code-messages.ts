// The code aspect's request body, read from what a surface sent: a body that isn't one is 400
// `contract`. Each action's params are checked by the Repo DO as it reads them (code-ops.ts).
import { HttpError } from "@githost/lib/http-error";
import { isRecord, repoName } from "../git/git-messages.ts";
import type { CodeBody } from "./code.ts";

function parseCodeBody(body: unknown): CodeBody {
  if (!isRecord(body))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body must be an object",
    });
  const params = body.params ?? {};
  if (!isRecord(params))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "params must be an object",
    });
  const pull = body.pull;
  if (
    pull !== undefined &&
    (typeof pull !== "number" || !Number.isSafeInteger(pull) || pull < 1)
  )
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "pull must be a pull request's number",
    });
  const headRepoId = body.headRepoId;
  if (
    headRepoId !== undefined &&
    headRepoId !== null &&
    (typeof headRepoId !== "number" ||
      !Number.isSafeInteger(headRepoId) ||
      headRepoId < 1)
  )
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "headRepoId must be a repository's id, or null",
    });
  return {
    repo: repoName(body.repo),
    params,
    ...(pull === undefined ? {} : { pull }),
    ...(body.headRepo === undefined
      ? {}
      : { headRepo: repoName(body.headRepo) }),
    ...(headRepoId === undefined ? {} : { headRepoId }),
  };
}

export { parseCodeBody };
