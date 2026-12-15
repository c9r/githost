// repo's service scope as the workerd suite's RepoService binding (vitest.config.ts): the session
// aspect's reads of a program's or a goal repository's files, `POST /code/blobs`, answered as repo's
// code route answers them (CodeRead) from test/fixtures/repo-files.ts. A repository not there is
// not found, as one the agent can't read is. It decides nothing about the claim: repo's own suite
// replays auth's (apps/repo/test/fixtures/code.ts); this only asks that one came.
import { REPO_FILES } from "./fixtures/repo-files.ts";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function fakeRepoService(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/code/blobs")
    return Response.json(
      { type: "not-found", message: "Not Found" },
      { status: 404 },
    );
  if (!(request.headers.get("Authorization") ?? "").startsWith("Bearer v2."))
    return Response.json(
      { type: "claims-missing", message: "This endpoint takes service claims" },
      { status: 401 },
    );
  const body: unknown = await request.json();
  const repo = isRecord(body) && isRecord(body.repo) ? body.repo : {};
  const params = isRecord(body) && isRecord(body.params) ? body.params : {};
  const at = REPO_FILES[String(repo.owner) + "/" + String(repo.name)];
  if (at === undefined)
    return Response.json({ refused: "not-found", message: "Not Found" });
  const ref = params.ref;
  if (ref !== undefined && ref !== at.commit)
    return Response.json({
      ok: false,
      status: 404,
      value: { message: "unknown ref " + JSON.stringify(ref) },
    });
  const paths = Array.isArray(params.paths) ? params.paths : [];
  return Response.json({
    ok: true,
    value: {
      ref: ref === undefined ? "refs/heads/main" : at.commit,
      commit: at.commit,
      files: paths.map((path: unknown) => {
        const text = at.files[String(path)];
        return text === undefined
          ? { path, oid: null }
          : { path, oid: "f".repeat(40), text };
      }),
    },
  });
}

export { fakeRepoService };
