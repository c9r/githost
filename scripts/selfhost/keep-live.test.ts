import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CfResult } from "./cf.ts";
import { keptSecrets, liveOf, readLiveVersion } from "./keep-live.ts";

const ok = (v: unknown): CfResult => ({
  code: 0,
  stdout: JSON.stringify(v),
  stderr: "",
});

const version = {
  bindings: [
    { type: "plain_text", name: "PUBLIC_ORIGIN", text: "https://g.example" },
    { type: "secret_text", name: "SERVICE_KEYS" },
    { type: "secret_text", name: "ADMIN_CLAIM" },
    { type: "d1", name: "directory" },
  ],
  containers: [
    {
      class_name: "EngineDomain",
      name: "g-engine",
      images: { engine: "registry.cloudflare.com/a/githost-engine@sha256:ab" },
    },
  ],
};

void describe("liveOf", () => {
  void it("keeps vars' values, secrets' names and images by key", () => {
    const live = liveOf("g-engine", version.bindings, version.containers);
    assert.deepEqual(live.vars, { PUBLIC_ORIGIN: "https://g.example" });
    assert.deepEqual([...live.secrets].sort(), ["ADMIN_CLAIM", "SERVICE_KEYS"]);
    assert.deepEqual(live.images, {
      engine: "registry.cloudflare.com/a/githost-engine@sha256:ab",
    });
  });
});

void describe("keptSecrets", () => {
  void it("declares only what's declared and live", () => {
    const live = liveOf("g-auth", version.bindings, []);
    assert.deepEqual(
      keptSecrets(["SERVICE_KEYS", "NEW_SECRET", "ADMIN_CLAIM"], live),
      ["SERVICE_KEYS", "ADMIN_CLAIM"],
    );
  });
});

void describe("readLiveVersion", () => {
  void it("reads the one version a Worker serves", async () => {
    const asked: string[][] = [];
    const live = await readLiveVersion(async (args) => {
      asked.push(args);
      return args[1] === "deployments"
        ? ok({
            deployments: [
              { versions: [{ version_id: "v1", percentage: 100 }] },
            ],
          })
        : ok(version);
    }, "g-engine");
    assert.notEqual(typeof live, "string");
    assert.deepEqual(asked[1], [
      "workers",
      "versions",
      "get",
      "v1",
      "--worker",
      "g-engine",
    ]);
  });
  void it("refuses a Worker split across two versions", async () => {
    const live = await readLiveVersion(
      async () =>
        ok({
          deployments: [
            {
              versions: [
                { version_id: "v1", percentage: 50 },
                { version_id: "v2", percentage: 50 },
              ],
            },
          ],
        }),
      "g-web",
    );
    assert.equal(typeof live, "string");
  });
  void it("says why a Worker isn't live", async () => {
    const live = await readLiveVersion(
      async () => ({
        code: 1,
        stdout: "",
        stderr: "[10007] This Worker does not exist on your account.",
      }),
      "g-web",
    );
    assert.equal(typeof live, "string");
    assert.match(typeof live === "string" ? live : "", /isn't live: \[10007\]/);
  });
});
