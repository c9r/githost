// A fork of a private repository stays private on every route that changes visibility
// (forks/visibility.ts; hardening.md M1). rev-git found the legacy PATCH, which the web's settings
// page sends, without the rule v3's PATCH had.
import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { JsonObject } from "../src/json";

const ADMIN = "Bearer test-admin";

async function call(
  method: string,
  path: string,
  auth: string,
  body?: unknown,
): Promise<{ status: number; json: JsonObject }> {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      authorization: auth,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : {}) as JsonObject,
  };
}

function bearer(json: JsonObject): string {
  if (typeof json.token !== "string")
    throw new Error(`no token: ${JSON.stringify(json)}`);
  return `Bearer ${json.token}`;
}

const ORG = "fvorg";
let owner: string; // owns fvorg, and forks fvorg's repositories into fvo
const visibility = async (full: string) =>
  (await call("GET", `/api/v3/repos/${full}`, owner)).json.visibility;

beforeAll(async () => {
  owner = bearer(
    (await call("POST", "/api/users", ADMIN, { login: "fvo" })).json,
  );
  expect((await call("POST", "/api/orgs", owner, { login: ORG })).status).toBe(
    201,
  );
  for (const [name, vis] of [
    ["secret", "private"],
    ["open", "public"],
  ] as const) {
    const made = await call("POST", "/api/repos", owner, {
      owner: ORG,
      name,
      visibility: vis,
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const fork = await call(
      "POST",
      `/api/v3/repos/${ORG}/${name}/forks`,
      owner,
      {},
    );
    expect(fork.status, JSON.stringify(fork.json)).toBe(202);
  }
});

describe("a fork's shape", () => {
  it("says fork: true on the fork, and false on its parent", async () => {
    const read = async (full: string): Promise<unknown> =>
      (await call("GET", `/api/v3/repos/${full}`, owner)).json.fork;
    expect([await read("fvo/open"), await read(`${ORG}/open`)]).toEqual([
      true,
      false,
    ]);
  });
});

describe("a fork's visibility", () => {
  it("refuses making a fork of a private repository public, on the legacy route and v3's", async () => {
    expect(await visibility("fvo/secret")).toBe("private");
    const legacy = await call(
      "PATCH",
      `/api/repos/${encodeURIComponent("fvo/secret")}`,
      owner,
      {
        visibility: "public",
      },
    );
    expect(legacy.status, JSON.stringify(legacy.json)).toBe(422);
    expect(JSON.stringify(legacy.json)).toContain(
      "a fork of a private repository can't be made public",
    );
    const v3 = await call("PATCH", "/api/v3/repos/fvo/secret", owner, {
      private: false,
    });
    expect(v3.status, JSON.stringify(v3.json)).toBe(422);
    expect(v3.json.message).toBe(
      "a fork of a private repository can't be made public",
    );
    expect(await visibility("fvo/secret")).toBe("private");
  });

  it("lets a fork of a public repository, and a repository that isn't a fork, change", async () => {
    for (const full of ["fvo/open", `${ORG}/secret`]) {
      expect(
        (
          await call("PATCH", `/api/repos/${encodeURIComponent(full)}`, owner, {
            visibility: "private",
          })
        ).status,
      ).toBe(200);
      const back = await call(
        "PATCH",
        `/api/repos/${encodeURIComponent(full)}`,
        owner,
        {
          visibility: "public",
        },
      );
      expect(back.status, `${full}: ${JSON.stringify(back.json)}`).toBe(200);
      expect(await visibility(full)).toBe("public");
    }
  });
});
