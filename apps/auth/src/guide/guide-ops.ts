// The guide aspect's reads (guide.ts): a session's files, through repo's code reads (RepoService
// `POST /code/blobs`, one subrequest each), under S(auth, session) on the agent's own seal, so repo
// decides each as for the agent itself (apps/repo/src/code/code.ts requireCodeRead): auth reads
// nothing the agent couldn't.
//
// A role's guide is at most 2 calls, whatever the files: the program's tip with its config, the
// role's file under `roles/` and CLAUDE.md; then, at the commit that answered, the role's file
// when the config keeps roles elsewhere and CLAUDE.md's imports, if either is wanted. A goal
// repository's transcripts config is 1 call (none when it's the program, whose config the guide's
// first call read).
import { HttpError } from "@githost/lib/http-error";
import { read as readCode } from "@githost/repo/code-client";
import type { CodeFailed, Refused, SurfaceAccess } from "@githost/repo/packs";
import type * as Account from "../account/account.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import { signService } from "../sign.ts";
import * as Guide from "./guide.ts";

/** A role asked of a program: the file `<roles>/<role>.md` there. */
interface GuideAsk {
  readonly program: string;
  readonly role: string;
}

/** Files as one read answered them: the commit, and each path's text (null: none, or too large). */
interface GuideFiles {
  readonly commit: string;
  readonly files: ReadonlyMap<string, string | null>;
}

/** A role's guide as read, and its program's config (which the goal's repository may share). */
interface GuideOfRole {
  readonly guide: Guide.Read;
  readonly config: Guide.Config;
}

/**
 * repo's code reads for this agent's `session`: S(auth, session) on the agent's own seal (signing
 * only, no call). One serves a request's reads; it lives CLAIMS_MS.
 */
async function codeAccess(
  access: Account.ContextAccess,
  session: string,
): Promise<SurfaceAccess> {
  const { context } = access;
  const seal = await CredentialOps.sealAgent(context, {
    session,
    rid: access.rid,
    now: Date.now(),
  });
  const claim = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { on: seal },
    rid: access.rid,
  });
  return { RepoService: context.env.RepoService, claim };
}

/** `paths` in `repo` (`owner/name`) at `ref` (its tip when undefined): 1 call. */
async function readFiles(
  code: SurfaceAccess,
  repo: string,
  ref: string | undefined,
  paths: readonly string[],
): Promise<GuideFiles | CodeFailed | Refused> {
  const slash = repo.indexOf("/");
  const out = await readCode(code, {
    repo: { owner: repo.slice(0, slash), name: repo.slice(slash + 1) },
    action: "blobs",
    params: { ...(ref === undefined ? {} : { ref }), paths: [...paths] },
  });
  if ("refused" in out || !out.ok) return out;
  return {
    commit: out.value.commit,
    files: new Map(out.value.files.map((f) => [f.path, f.text ?? null])),
  };
}

/** A program that couldn't be read: 503 while the agent's grant is on its way, else 422. */
function unreadable(program: string, out: CodeFailed | Refused): HttpError {
  if ("refused" in out && out.refused === "grant-pending")
    return new HttpError({
      status: 503,
      type: "grant-pending",
      message: "This agent's grant hasn't reached its home yet: try again",
    });
  return new HttpError({
    status: 422,
    type: "no-program",
    message: "No program repository " + program + " that this agent can read",
  });
}

/**
 * The guide for `ask.role` from `ask.program` at its tip, as the agent may read it (≤ 2 calls), with
 * the program's config. 422 `no-program` when the agent can't read the program (or it's empty),
 * `no-role` when the role's file isn't there.
 */
async function readGuide(
  code: SurfaceAccess,
  ask: GuideAsk,
): Promise<GuideOfRole> {
  const usual = "roles/" + ask.role + ".md";
  const first = await readFiles(code, ask.program, undefined, [
    Guide.CONFIG_PATH,
    usual,
    Guide.CLAUDE_PATH,
  ]);
  if (!("files" in first)) throw unreadable(ask.program, first);
  const config = Guide.configOf(first.files.get(Guide.CONFIG_PATH) ?? null);
  const rolePath = Guide.rolesOf(config) + "/" + ask.role + ".md";
  const claude = first.files.get(Guide.CLAUDE_PATH) ?? null;
  const imports = claude === null ? [] : Guide.importsOf(claude);
  const wanted = [...(rolePath === usual ? [] : [rolePath]), ...imports];
  const second =
    wanted.length === 0
      ? first
      : await readFiles(code, ask.program, first.commit, wanted);
  if (!("files" in second)) throw unreadable(ask.program, second);
  const roleText =
    (rolePath === usual ? first : second).files.get(rolePath) ?? null;
  if (roleText === null)
    throw new HttpError({
      status: 422,
      type: "no-role",
      message:
        "No role " +
        ask.role +
        " in " +
        ask.program +
        ": " +
        rolePath +
        " isn't there on its default branch",
    });
  const guide = Guide.assemble({
    role: ask.role,
    program: ask.program,
    commit: first.commit,
    rolePath,
    roleText,
    claude,
    imports: new Map(imports.map((p) => [p, second.files.get(p) ?? null])),
  });
  return { guide, config };
}

/**
 * How `repo`'s sessions' transcripts are kept, as its config at its tip says (1 call). A repository
 * the agent can't read, an empty one, or one without a config says nothing: githost's default.
 */
async function readTranscripts(
  code: SurfaceAccess,
  repo: string,
): Promise<Guide.Transcripts> {
  const out = await readFiles(code, repo, undefined, [Guide.CONFIG_PATH]);
  return Guide.transcriptsOf(
    Guide.configOf(
      "files" in out ? (out.files.get(Guide.CONFIG_PATH) ?? null) : null,
    ),
  );
}

export type { GuideAsk as Ask, GuideOfRole as OfRole };
export { codeAccess, readGuide, readTranscripts };
