// `agent_owner` is {login, type} everywhere (API.md): on users, on what an agent wrote (kept at
// write, collab/3), in collaborator lists (the directory's self-join), and on an agent made before
// the type was kept, once its alarm has filled it in (Account v5).
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type J = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : null) as J & J[],
  };
}
const ok = async (
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => {
  const r = await call(method, path, body, headers);
  expect(
    r.status,
    `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`,
  ).toBeLessThan(300);
  return r.json;
};
async function user(login: string) {
  return as(String((await ok("POST", "/api/users", { login })).token));
}
const e = env;

describe("agent_owner", () => {
  it("is {login, type}: an org's agent on its user, its comment and the collaborators list", async () => {
    const ina = await user("ao-ina");
    await ok("POST", "/api/orgs", { login: "ao-guild" }, ina);
    const made = await ok(
      "POST",
      "/api/v3/orgs/ao-guild/agents",
      { login: "ao-triage" },
      ina,
    );
    expect(made.login).toBe("ao-guild/ao-triage");
    const triage = encodeURIComponent(String(made.login));
    const O = { login: "ao-guild", type: "Organization" };
    expect((await ok("GET", `/api/v3/users/${triage}`)).agent_owner).toEqual(O);

    await ok(
      "POST",
      "/api/repos",
      { owner: "ao-ina", name: "site", visibility: "public" },
      ina,
    );
    const inv = await ok(
      "PUT",
      `/api/v3/repos/ao-ina/site/collaborators/${triage}`,
      { permission: "triage" },
      ina,
    );
    assert(typeof inv.id === "number", "the invitation has no id");
    await ok(
      "PATCH",
      `/api/v3/users/${triage}/repository_invitations/${inv.id}`,
      undefined,
      ina,
    );
    const minted = await ok(
      "POST",
      `/api/v3/users/${triage}/tokens`,
      {
        name: "t",
        permissions: { issues: "write", metadata: "read" },
        repositories: ["ao-ina/site"],
        expires_at: null,
      },
      ina,
    );
    const bot = as(String(minted.token));
    expect(
      (await ok("GET", "/api/v3/user", undefined, bot)).agent_owner,
    ).toEqual(O);

    const issue = await ok(
      "POST",
      "/api/v3/repos/ao-ina/site/issues",
      { title: "t" },
      ina,
    );
    assert(typeof issue.number === "number", "the issue has no number");
    const c = await ok(
      "POST",
      `/api/v3/repos/ao-ina/site/issues/${issue.number}/comments`,
      { body: "on it" },
      bot,
    );
    expect((c.user as J).agent_owner).toEqual(O);
    const listed = (await ok(
      "GET",
      `/api/v3/repos/ao-ina/site/issues/${issue.number}/comments`,
      undefined,
      ina,
    )) as J[];
    const [first] = listed;
    assert(first !== undefined, "no comments listed");
    expect((first.user as J).agent_owner).toEqual(O);

    const people = (await ok(
      "GET",
      "/api/v3/repos/ao-ina/site/collaborators?affiliation=direct",
      undefined,
      ina,
    )) as J[];
    expect(
      people.find((p) => p.login === "ao-guild/ao-triage")?.agent_owner,
    ).toEqual(O);
  });

  it("an agent made before the type was kept gets it from its alarm, once", async () => {
    const ina = await user("ao-pat");
    const made = await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "ao-pbot" },
      ina,
    );
    expect(made.login).toBe("ao-pat/ao-pbot");
    const stub = e.ACCOUNT.get(e.ACCOUNT.idFromName("ao-pat/ao-pbot"));
    // As an agent made before Account v5: the owner's login and id, no type.
    await runInDurableObject(stub, (_i, state: DurableObjectState) =>
      state.storage.sql.exec("UPDATE account SET owner_type = NULL"),
    );
    expect(
      (await ok("GET", "/api/v3/users/ao-pat%2Fao-pbot")).agent_owner,
    ).toEqual({
      login: "ao-pat",
      type: null,
    });
    await runDurableObjectAlarm(stub);
    expect(
      (await ok("GET", "/api/v3/users/ao-pat%2Fao-pbot")).agent_owner,
    ).toEqual({
      login: "ao-pat",
      type: "User",
    });
  });

  it("an agent whose owner is gone looks once, records that it did, and shows type null", async () => {
    const ina = await user("ao-quin");
    const made = await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "ao-qbot" },
      ina,
    );
    expect(made.login).toBe("ao-quin/ao-qbot");
    const stub = e.ACCOUNT.get(e.ACCOUNT.idFromName("ao-quin/ao-qbot"));
    // As an older agent whose owner (id known) has since gone: no type, and none to find.
    await runInDurableObject(stub, (_i, state: DurableObjectState) =>
      state.storage.sql.exec(
        "UPDATE account SET owner = 'ao-gone', owner_type = NULL",
      ),
    );
    await runDurableObjectAlarm(stub);
    const kept = await runInDurableObject(
      stub,
      (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ t: string | null }>("SELECT owner_type AS t FROM account")
          .one().t,
    );
    expect(kept).toBe("");
    expect(
      (await ok("GET", "/api/v3/users/ao-quin%2Fao-qbot")).agent_owner,
    ).toEqual({
      login: "ao-gone",
      type: null,
    });
  });
});
