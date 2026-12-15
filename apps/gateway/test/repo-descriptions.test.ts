// The Tenant index keeps each repository's description (at most GitHub's 350 characters), follows
// its edits, and returns it in the account lists (GET /users/:u/repos, /orgs/:org/repos) and the
// caller's (GET /user/repos).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantStub } from "../src/env";
import { MAX_REPO_DESCRIPTION } from "../src/tenant";
import type { RepoEvent, StateMessage } from "../src/events/emit";
import { reader } from "./reader";

const T = 9101;
const stub = () => tenantStub(env, T);
const made = (rid: number, full: string): RepoEvent => ({
  seq: 1,
  id: `${rid}:1`,
  repo: { id: rid, full_name: full, visibility: "public", tenant: T },
  type: "repository",
  action: "created",
  actor: { id: 0, login: "o", type: "User" },
  at: new Date().toISOString(),
  payload: { collaborators: [{ login: "ada", role: "admin", refs: null }] },
});
const state = (
  rid: number,
  full: string,
  v: number,
  description: string | null,
): StateMessage => ({
  type: "githost.state",
  id: `${rid}:state:${v}`,
  v,
  repo: { id: rid, full_name: full, visibility: "public", tenant: T },
  summary: {
    head: "main",
    refs: 1,
    updatedAt: 1,
    lastPush: null,
    openReviews: 0,
  },
  reviews: [],
  registry: { description, default_branch: "main", pushed_at: null },
});

describe("repository descriptions in the index", () => {
  it("are kept, bounded at 350 characters, follow edits, and come back in the lists", async () => {
    const long = "x".repeat(MAX_REPO_DESCRIPTION + 50);
    await stub().ingest(
      T,
      [
        made(1, "ada/maps"),
        state(1, "ada/maps", 1, "Maps of everything"),
        made(2, "ada/long"),
        state(2, "ada/long", 1, long),
        made(3, "ada/none"),
        state(3, "ada/none", 1, null),
      ],
      {},
    );
    const owned = async () =>
      new Map(
        (await stub().ownerRepoPage(reader("zed"), "ada", false, "", 10)).map(
          (r) => [r.name, r.description],
        ),
      );
    let byName = await owned();
    expect(byName.size).toBe(3);
    expect(byName.get("ada/maps")).toBe("Maps of everything");
    expect(byName.get("ada/long")).toBe(long.slice(0, MAX_REPO_DESCRIPTION));
    expect(byName.get("ada/none")).toBeNull();
    // An edit (a newer state message) replaces it; an older one doesn't.
    await stub().ingest(
      T,
      [
        state(1, "ada/maps", 3, "Maps, now with rivers"),
        state(1, "ada/maps", 2, "stale"),
      ],
      {},
    );
    byName = await owned();
    expect(byName.get("ada/maps")).toBe("Maps, now with rivers");
    // The caller's own list carries it too.
    const mine = await stub().repoPage(reader("ada"), "", 10);
    expect(mine.find((r) => r.name === "ada/maps")?.description).toBe(
      "Maps, now with rivers",
    );
  });
});
