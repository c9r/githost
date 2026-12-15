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
import { agentStart } from "../src/agent-start.ts";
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
): Promise<{ status: number; text: string }> {
  const ns = await mf.getDurableObjectNamespace(
    "ContainerDomain",
    "githost-engine",
  );
  const res = await ns.getByName("runner-a").fetch("https://container/boot", {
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
    ] as const) {
      const r = await boot(body, bearer);
      assert.equal(r.status, status, r.text);
    }
  });

  void it("says when this githost runs no containers", async () => {
    const r = await boot(BODY, await seal("repo", "container.boot", 7));
    assert.equal(r.status, 501);
    assert.match(r.text, /runs no containers/);
  });

  void it("starts a container with no secret in its environment", () => {
    assert.deepEqual(
      agentStart("image", "https://githost.example", "key").env,
      {
        GITHOST_URL: "https://githost.example",
        GITHOST_GATEWAY: "http://gateway.internal",
        GITHOST_CLAUDE: "key",
        GITHOSTD_TOKEN: "added-outside",
      },
    );
  });
});
