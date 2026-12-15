// The visibility beacon (src/repo/beacon.ts; program notebooks/edge-cache.md): RepoService's
// `/-/vis/:owner/:name`, answered here in-process (handleRepoService's default beacon), as the
// cached entrypoint answers it in production. What a cache may keep is the headers: only "public",
// tagged with the repository's id; anything else never kept.
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import type { D1Like } from "@githost/directory/d1";
import { BEACON_MAX_AGE_S } from "../src/repo/beacon-port.ts";
import { answerBeacon } from "../src/repo/beacon.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

async function made(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
): Promise<void> {
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const res = await stub.fetch("https://repo/", {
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
  expect(res.status).toBe(201);
}

/** A directory whose every read fails. */
const failingD1: D1Like = {
  withSession: () => {
    throw new Error("D1 down");
  },
};

const ask = (path: string, method = "GET"): Promise<Response> =>
  handleRepoService(new Request("https://repo.local" + path, { method }), env);

describe("the visibility beacon", () => {
  it("keeps a public repository's answer, tagged by its id, and nothing else", async () => {
    await made(3301, "shown", "public");
    await made(3302, "hidden", "private");

    const shown = await ask("/-/vis/acme/shown");
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({ public: true, repoId: 3301 });
    expect(shown.headers.get("cache-control")).toBe(
      `public, max-age=${String(BEACON_MAX_AGE_S)}`,
    );
    expect(shown.headers.get("cache-tag")).toBe("repo:3301");
    // Any case: the key is the name lowercased, as the directory matches it.
    expect(await (await ask("/-/vis/ACME/Shown")).json()).toEqual({
      public: true,
      repoId: 3301,
    });

    for (const path of ["/-/vis/acme/hidden", "/-/vis/acme/nothing"]) {
      const res = await ask(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ public: false });
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.has("cache-tag")).toBe(false);
    }
  });

  it("answers a failing lookup not public, never kept, and only GETs of its one path", async () => {
    const failing = await answerBeacon(
      new Request("https://repo.local/-/vis/acme/shown"),
      {
        directory: reads(failingD1),
        repo: { RepoDomain: env.RepoDomain, token: undefined },
      },
    );
    expect(await failing.json()).toEqual({ public: false });
    expect(failing.headers.get("cache-control")).toBe("no-store");

    expect((await ask("/-/vis/acme/shown", "POST")).status).toBe(404);
    expect((await ask("/-/vis/acme")).status).toBe(404);
    expect((await ask("/-/vis/acme/shown/more")).status).toBe(404);
  });
});
