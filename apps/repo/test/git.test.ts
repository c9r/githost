// git's calls on repo, end to end in the Workers runtime: RepoService checks git's claim, resolves
// the name in the directory D1 and forwards to the repository's RepoDomain, which decides and answers
// packs.ts's contract (refusals as answers, sent 200).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import type { RefsRequest, RefsResult, Refused } from "../src/packs/packs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const MAIN = "2".repeat(40);
const TAG = "5".repeat(40);
const TAGGED = "1".repeat(40);

const OWNER: Principal = {
  kind: "user",
  id: 11,
  login: "acme",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};

/** A repository in the directory and its RepoDomain, with refs. */
async function repository(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string, string | null])[],
): Promise<void> {
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await runInDurableObject(stub, (_: RepoDomain, state: DurableObjectState) => {
    for (const [ref, oid, peeled] of refs)
      state.storage.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?)",
        ref,
        oid,
        peeled,
      );
  });
}

/** git's service claim for `purpose`, on the owner's seal or for no one. */
async function gitClaim(
  purpose: "fetch" | "push",
  signedIn: boolean,
): Promise<string> {
  if (!signedIn)
    return testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    });
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: OWNER,
  });
  return testSeal({
    iss: "git",
    key: TEST_KEYS.gitPrivate,
    sub: { kind: "service", purpose, on: seal },
  });
}

function refsRequest(
  name: string,
  service: RefsRequest["service"],
  more: Partial<RefsRequest> = {},
): RefsRequest {
  return {
    repo: { owner: "acme", name },
    service,
    protocol: 2,
    symrefs: true,
    peel: true,
    unborn: true,
    ...more,
  };
}

async function postRefs(
  claim: string,
  req: RefsRequest,
): Promise<{ status: number; body: unknown }> {
  const res = await handleRepoService(
    new Request("https://repo/git/refs", {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify(req),
    }),
    env,
  );
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  await repository(901, "widgets", "private", [
    ["refs/heads/main", MAIN, null],
    ["refs/tags/v1", TAG, TAGGED],
    ["refs/reviews/7/head", MAIN, null],
  ]);
  await repository(902, "open", "public", [["refs/heads/main", MAIN, null]]);
  await repository(903, "empty", "private", []);
});

describe("RepoService POST /git/refs", () => {
  it("advertises the owner's refs and HEAD, with review refs left out and tags peeled", async () => {
    const got = await postRefs(
      await gitClaim("fetch", true),
      refsRequest("widgets", "upload-pack"),
    );
    expect(got).toEqual({
      status: 200,
      body: {
        head: { target: "refs/heads/main", oid: MAIN },
        refs: [
          { name: "refs/heads/main", oid: MAIN },
          { name: "refs/tags/v1", oid: TAG, peeled: TAGGED },
        ],
        capabilities: [],
      } satisfies RefsResult,
    });
  });

  it("narrows to ls-refs' prefixes, finds the repository by any case, and leaves tags unpeeled when asked", async () => {
    const got = await postRefs(await gitClaim("fetch", true), {
      ...refsRequest("WIDGETS", "upload-pack", { refPrefixes: ["refs/tags/"] }),
      peel: false,
    });
    expect(got.body).toEqual({
      head: { target: "refs/heads/main", oid: MAIN },
      refs: [{ name: "refs/tags/v1", oid: TAG }],
      capabilities: [],
    });
  });

  it("reads each prefix as a range of names, a part of a name too, as many as 49, and past them advertises all", async () => {
    const refsOf = async (refPrefixes: string[]): Promise<unknown> =>
      Reflect.get(
        Object(
          (
            await postRefs(await gitClaim("fetch", true), {
              ...refsRequest("widgets", "upload-pack", { refPrefixes }),
              peel: false,
            })
          ).body,
        ),
        "refs",
      );
    expect(await refsOf(["refs/heads/ma", "refs/tags/v"])).toEqual([
      { name: "refs/heads/main", oid: MAIN },
      { name: "refs/tags/v1", oid: TAG },
    ]);
    expect(await refsOf(["refs/heads/mainline", "refs/notes/"])).toEqual([]);
    // git asks six prefixes for each ref a fetch names, so four refs are past 24: each narrows still.
    const others = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => "refs/x" + String(i));
    expect(await refsOf([...others(48), "refs/tags/v"])).toEqual([
      { name: "refs/tags/v1", oid: TAG },
    ]);
    expect(await refsOf([...others(49), "refs/tags/v"])).toEqual([
      { name: "refs/heads/main", oid: MAIN },
      { name: "refs/tags/v1", oid: TAG },
    ]);
  });

  it("answers a push's advertisement with repo's capabilities", async () => {
    const got = await postRefs(
      await gitClaim("push", true),
      refsRequest("widgets", "receive-pack", { protocol: 0, unborn: false }),
    );
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({
      capabilities: ["atomic", "push-options"],
    });
  });

  it("answers an empty repository's unborn HEAD", async () => {
    const got = await postRefs(
      await gitClaim("fetch", true),
      refsRequest("empty", "upload-pack"),
    );
    expect(got.body).toEqual({
      head: { target: "refs/heads/main", oid: null },
      refs: [],
      capabilities: [],
    });
  });

  it("serves a public repository signed out", async () => {
    const got = await postRefs(
      await gitClaim("fetch", false),
      refsRequest("open", "upload-pack"),
    );
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ refs: [{ name: "refs/heads/main" }] });
  });

  it("asks a signed-out caller for credentials, for a private repository and a missing one alike", async () => {
    const auth: Refused = {
      refused: "auth",
      message: "authentication required",
    };
    for (const name of ["widgets", "nope"])
      expect(
        await postRefs(
          await gitClaim("fetch", false),
          refsRequest(name, "upload-pack"),
        ),
      ).toEqual({ status: 200, body: auth });
  });

  it("refuses a signed-out push's advertisement", async () => {
    const got = await postRefs(
      await gitClaim("push", false),
      refsRequest("open", "receive-pack", { protocol: 0 }),
    );
    expect(got.body).toEqual({
      refused: "auth",
      message: "authentication required",
    });
  });

  it("answers not-found for a missing repository to a signed-in caller", async () => {
    expect(
      await postRefs(
        await gitClaim("fetch", true),
        refsRequest("nope", "upload-pack"),
      ),
    ).toEqual({
      status: 200,
      body: { refused: "not-found", message: "repository not found" },
    });
  });

  it("takes only git's claim, for the service's own purpose: anything else is an error, not an answer", async () => {
    const fetchClaim = await gitClaim("fetch", true);
    const wrongPurpose = await postRefs(
      fetchClaim,
      refsRequest("widgets", "receive-pack"),
    );
    expect(wrongPurpose.status).toBe(403);
    const api = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "fetch", anonymous: true },
    });
    expect(
      (await postRefs(api, refsRequest("open", "upload-pack"))).status,
    ).toBe(403);
  });
});
