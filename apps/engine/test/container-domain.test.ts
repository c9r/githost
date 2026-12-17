// ContainerDomain's door (container-domain.ts): the engine Worker built as it deploys and run in
// Miniflare, where no Container is bound. Who may boot what, and that a githost without containers says
// so. A container's life is container-life.test.ts.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { agentStart, imageOf } from "../src/agent-start.ts";
import { builtWorker } from "./built-worker.ts";

const keys = makeKeys();
const BODY = { kind: "agent", runnerId: "runner-a", ownerId: 101, agentId: 7 };
let mf: Miniflare;

async function seal(
  iss: "repo" | "api",
  purpose: string,
  agentId: number,
): Promise<string> {
  const ring = keys.service[iss];
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss, ring: "service" });
  return signClaims(key, {
    sub: { kind: "service", purpose, for: agentId },
    aud: ["engine"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

async function boot(
  body: unknown,
  bearer: string,
  path = "boot",
  runnerId = "runner-a",
): Promise<{ status: number; text: string }> {
  const ns = await mf.getDurableObjectNamespace(
    "ContainerDomain",
    "githost-engine",
  );
  const res = await ns.getByName(runnerId).fetch("https://container/" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + bearer },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

before(async () => {
  const built = await builtWorker(resolve(import.meta.dirname, ".."));
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        CLAUDE_KEYS: keys.shared["CLAUDE_KEYS"] ?? "",
        RUNNER_SECRET: "s".repeat(40),
      }),
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

void describe("ContainerDomain", () => {
  void it("takes only repo's seal for this agent, and only this container", async () => {
    const good = await seal("repo", "container.boot", 7);
    for (const [bearer, body, status] of [
      [await seal("api", "container.boot", 7), BODY, 403],
      [await seal("repo", "runner.dispatch", 7), BODY, 403],
      [await seal("repo", "container.boot", 8), BODY, 403],
      [good, { ...BODY, runnerId: "runner-b" }, 400],
      [good, { ...BODY, kind: "job" }, 400],
      [good, { ...BODY, ownerId: "101" }, 400],
      [good, { ...BODY, size: "standard-9" }, 400],
      [good, { ...BODY, size: "basic" }, 400],
      [good, { ...BODY, image: "safari" }, 400],
    ] as const) {
      const r = await boot(body, bearer);
      assert.equal(r.status, status, r.text);
    }
  });

  void it("carries a machine call only under repo's seal for its own agent, and only while it runs", async () => {
    const ns = await mf.getDurableObjectNamespace(
      "ContainerDomain",
      "githost-engine",
    );
    const call = async (
      bearer: string | null,
      path = "machine/ls?path=",
      method = "GET",
      runnerId = "runner-m",
    ): Promise<number> => {
      const res = await ns
        .getByName(runnerId)
        .fetch("https://container/" + path, {
          method,
          headers: bearer === null ? {} : { authorization: "Bearer " + bearer },
        });
      await res.text();
      return res.status;
    };
    const good = await seal("repo", "container.machine", 7);
    assert.equal(await call(null), 401);
    assert.equal(await call(await seal("api", "container.machine", 7)), 403);
    assert.equal(await call(await seal("repo", "container.boot", 7)), 403);
    // No agent has been booted here: nobody's machine to open.
    assert.equal(await call(good), 403);
    assert.equal(await call(good, "machine/rm?path=x"), 404);
    assert.equal(await call(good, "machine/ls", "PUT"), 405);
    // Running ones are machine-door.test.ts's: Miniflare binds no Container.
  });

  void it("says when this githost runs no containers", async () => {
    const r = await boot(BODY, await seal("repo", "container.boot", 7));
    assert.equal(r.status, 501);
    assert.match(r.text, /runs no containers/);
  });

  void it("deletes a retired agent's folder and no other's, and never boots it again", async () => {
    const folders = await mf.getR2Bucket("folders", "githost-engine");
    const of = { ...BODY, runnerId: "runner-r" };
    await Promise.all([
      ...Array.from({ length: 1_005 }, (_, i) =>
        folders.put(`runner-r/pack-${String(i)}`, "x"),
      ),
      folders.put("runner-r2/manifest", "x"),
      folders.put("runner-a/manifest", "x"),
    ]);
    const forget = await seal("repo", "container.forget", 7);
    const wrong = await boot(
      of,
      await seal("repo", "container.boot", 7),
      "forget",
      "runner-r",
    );
    assert.equal(wrong.status, 403);
    for (let i = 0; i < 2; i++)
      assert.equal((await boot(of, forget, "forget", "runner-r")).status, 202);
    const left = async (): Promise<string[]> =>
      (await folders.list()).objects.map((o) => o.key).sort();
    for (let i = 0; i < 100 && (await left()).length > 2; i++)
      await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(await left(), ["runner-a/manifest", "runner-r2/manifest"]);
    const again = await boot(
      of,
      await seal("repo", "container.boot", 7),
      "boot",
      "runner-r",
    );
    assert.equal(again.status, 422);
    assert.match(again.text, /retired/);
  });

  void it("starts a container at the size asked, the smallest when none was", () => {
    assert.equal(
      agentStart("image", "https://githost.example", "key").instance,
      "standard-1",
    );
    assert.equal(
      agentStart("image", "https://githost.example", "key", {}, "standard-4")
        .instance,
      "standard-4",
    );
  });

  void it("starts the image asked, the standard one when the deploy hasn't the one asked", () => {
    const both = { agent: "reg/agent@1", "agent-web": "reg/agent-web@1" };
    assert.equal(imageOf(both, "standard"), "reg/agent@1");
    assert.equal(imageOf(both, "web"), "reg/agent-web@1");
    assert.equal(imageOf({ agent: "reg/agent@1" }, "web"), "reg/agent@1");
    assert.equal(imageOf({}, "standard"), undefined);
  });

  void it("starts a container with no secret in its environment", () => {
    assert.deepEqual(
      agentStart("image", "https://githost.example", "key").env,
      {
        GITHOST_URL: "https://githost.example",
        GITHOST_GATEWAY: "http://gateway.internal",
        GITHOST_LOGIN_DOOR: "http://login.internal",
        GITHOST_CLAUDE: "key",
        GITHOSTD_TOKEN: "added-outside",
        GITHOST_SIZE: "standard-1",
      },
    );
  });
});
