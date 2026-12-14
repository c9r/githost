// A repository object's owner type (hooks/store.ts repositoryObject): webhooks, notification threads
// and watches say what the REST API says. A person's repository is a User's, an organization's an
// Organization's, and an agent's (a Bot) a User's, as on REST (repo/access.ts).
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import { repoIdentity, type RepoEvent } from "../src/events/emit";
import { deliveryBody } from "../src/hooks/store";

let n = 0;

async function repoOf(ownerType: "User" | "Organization" | "Bot") {
  const owner = `wot-${ownerType.toLowerCase()}-${++n}`;
  const full = `${owner}/r`;
  const stub = repoStub(env, full);
  await stub.initRepo(
    {
      id: 97_000 + n,
      owner,
      ownerType,
      name: "r",
      visibility: "public",
      protected: [],
      createdAt: Date.now(),
    },
    full,
    [],
    SYSTEM,
  );
  return stub;
}

const event = (repo: RepoEvent["repo"]): RepoEvent => ({
  seq: 1,
  id: "wot:1",
  repo,
  type: "push",
  action: null,
  actor: { id: 1, login: "a", type: "User" },
  at: new Date(0).toISOString(),
  payload: { ref: "refs/heads/main" },
});

type Body = { repository: { owner: { login: string; type: string } } };

describe("webhook payloads: the repository's owner type", () => {
  for (const [ownerType, want] of [
    ["User", "User"],
    ["Organization", "Organization"],
    ["Bot", "User"],
  ] as const)
    it(`a ${ownerType}'s repository says ${want}, in its events and in what its hooks deliver`, async () => {
      const stub = await repoOf(ownerType);
      await runInDurableObject(stub, (_: Repo, state) => {
        const sql = state.storage.sql;
        const repo = repoIdentity(sql)!;
        expect(repo.owner_type).toBe(want);
        const body = deliveryBody(event(repo), "http://h", sql) as Body;
        expect(body.repository.owner.type).toBe(want);
        // An envelope sent before the type was carried: the Repo DO still knows its owner.
        const { owner_type: _type, ...old } = repo;
        const again = deliveryBody(event(old), "http://h", sql) as Body;
        expect(again.repository.owner.type).toBe(want);
      });
    });

  it("an envelope without the type, built where its repository isn't known, reads as before", () => {
    const body = deliveryBody(
      event({ id: 1, full_name: "o/r", visibility: "public" }),
      "http://h",
    ) as Body;
    expect(body.repository.owner).toEqual({ login: "o", type: "Organization" });
  });
});
