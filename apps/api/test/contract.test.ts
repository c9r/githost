// Contract replay (system-design.md, "How a route changes shape", rule 7): repo's fixtures for the
// two routes the acceptance interface calls on repo's Domains, replayed through api. The fake
// answers the fixture's status and answer; the test checks api sent the fixture's request (method,
// route, query, body shape) with the fixture's caller, and that api answered from the fixture.
//
// The fixtures' worlds name their own ids (org 104, repository 502); api's acceptance org is 1 and
// its repository is the one it just made, so the replay compares the request with the ids put in.
import { describe, expect, it } from "vitest";
import type { Fixture } from "../../repo/test/fixtures/fixture.ts";
import { REPO_FIXTURES } from "../../repo/test/fixtures/repo.ts";
import { TENANT_FIXTURES } from "../../repo/test/fixtures/tenant.ts";
import {
  NEW_REPO_ID,
  READER_ID,
  WRITER_ID,
  claimAt,
  fakeWorld,
} from "./fakes.ts";
import { ADMIN_AUTH, call } from "./http.ts";

/** The fixture's caller as api's claim reads: issuer, purpose and acting. */
function callerOf(f: Fixture<unknown, unknown>) {
  if (f.caller.kind !== "service") throw new Error("not a service caller");
  return {
    iss: f.caller.iss,
    purpose: f.caller.purpose,
    acting: f.caller.for === null ? "anonymous" : "for",
  };
}

describe("repo's fixtures, replayed through api", () => {
  it(TENANT_FIXTURES.acceptanceGrantsWritersAndReaders.name, async () => {
    const f = TENANT_FIXTURES.acceptanceGrantsWritersAndReaders;
    const w = fakeWorld();
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      body: { name: "acc-fixture", writers: ["w"], readers: ["r"] },
    });
    expect(r.status).toBe(201);
    const grant = w.sent.find((s) => s.to === "tenant");
    if (grant === undefined) throw new Error("no grant");
    expect(grant.method).toBe(f.method);
    expect(grant.path).toBe(f.route.replace(":repoId", String(NEW_REPO_ID)));
    // The fixture's body, with api's agents for its writer and reader.
    expect(grant.body).toEqual({
      grants: f.body.grants.map((g, i) => ({
        id: i === 0 ? WRITER_ID : READER_ID,
        role: g.role,
      })),
    });
    expect(f.status).toBe(204);
    expect(await claimAt(grant, "repo")).toEqual(callerOf(f));
  });

  it(REPO_FIXTURES.acceptanceReadsTheRefLog.name, async () => {
    const f = REPO_FIXTURES.acceptanceReadsTheRefLog;
    const answer = f.answer;
    if (!("items" in answer)) throw new Error("not a page");
    // The fixture's page, then nothing more (its next is the page's last seq).
    const w = fakeWorld({
      log: answer.items.map((u) => ({
        ...u,
        by: { accountId: WRITER_ID, ownerId: 1 },
      })),
    });
    const r = await call(w, "GET", "/acceptance/repos/pin/log", {
      auth: ADMIN_AUTH,
    });
    expect(r.status).toBe(200);
    const [first] = w.sent.filter((s) => s.to === "repo");
    if (first === undefined) throw new Error("no log call");
    expect(first.method).toBe(f.method);
    // The fixture asks one update at a time; api asks repo's most.
    expect(first.path).toBe(f.path.replace("limit=1", "limit=1000"));
    expect(await claimAt(first, "repo")).toEqual(callerOf(f));
    expect(r.body).toEqual(
      answer.items.map((u) => ({
        agent: "w",
        ref: u.ref,
        old: u.old,
        new: u.new,
      })),
    );
  });
});
