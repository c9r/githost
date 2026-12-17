import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  endDeployment,
  findDeployment,
  refusedLine,
  startDeployment,
  statusDescription,
  type DeploymentTarget,
} from "./deploy-record.ts";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

/** A target whose calls are kept, each answered by `answer` in turn. */
function target(
  answers: readonly Response[],
  repo = "githost/githost",
): { t: DeploymentTarget; seen: Seen[] } {
  const seen: Seen[] = [];
  let i = 0;
  return {
    seen,
    t: {
      host: "example.test",
      token: "tok",
      repo,
      post: (url, init) => {
        const text = typeof init.body === "string" ? init.body : undefined;
        seen.push({
          url,
          method: init.method ?? "GET",
          headers: new Headers(init.headers),
          body: text === undefined ? undefined : JSON.parse(text),
        });
        const a = answers[i++];
        return a === undefined
          ? Promise.reject(new Error("down"))
          : Promise.resolve(a);
      },
    },
  };
}

const created = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 201 });

void describe("statusDescription", () => {
  void it("says held, and keeps a why on one line within GitHub's 140", () => {
    assert.equal(
      statusDescription({ state: "success" }),
      "Held through the changeover.",
    );
    const why = `sign-in stopped\n  working ${"a".repeat(400)}`;
    const said = statusDescription({ state: "failure", why });
    assert.equal(said.length, 140);
    assert.ok(said.startsWith("sign-in stopped working "));
    assert.ok(said.endsWith("…"));
    assert.equal(
      statusDescription({ state: "error", why: " " }),
      "Stopped partway; the deploy gave no reason.",
    );
  });
});

void describe("refusedLine", () => {
  void it("says why not", () => {
    assert.match(refusedLine(403, "{}"), /deployments: write/);
    assert.match(refusedLine(404, ""), /no such repository/);
    assert.match(refusedLine(422, "No ref found"), /doesn't have this commit/);
    assert.match(refusedLine(500, "boom"), /HTTP 500: boom/);
    assert.match(refusedLine(undefined, "timeout"), /no answer/);
  });
});

void describe("startDeployment and endDeployment", () => {
  void it("makes the deployment of the commit to the host's environment, in progress, then ends it", async () => {
    const { t, seen } = target([
      created({ id: 7 }),
      created({ id: 1 }),
      created({ id: 2 }),
    ]);
    const started = await startDeployment(t, { commit: "abc123" });
    assert.equal(started.id, 7);
    assert.match(started.line, /deployment 7 of githost\/githost/);
    const line = await endDeployment(t, started.id, {
      state: "failure",
      why: "it broke",
    });
    assert.match(line, /^recorded: deployment 7, failure/);
    assert.deepEqual(
      seen.map((s) => [s.method, s.url]),
      [
        [
          "POST",
          "https://example.test/api/v3/repos/githost/githost/deployments",
        ],
        [
          "POST",
          "https://example.test/api/v3/repos/githost/githost/deployments/7/statuses",
        ],
        [
          "POST",
          "https://example.test/api/v3/repos/githost/githost/deployments/7/statuses",
        ],
      ],
    );
    assert.deepEqual(seen[0]?.body, {
      ref: "abc123",
      environment: "example.test",
      auto_merge: false,
      required_contexts: [],
      production_environment: true,
      description: "pnpm selfhost",
      payload: { tool: "pnpm selfhost" },
    });
    assert.deepEqual(seen[1]?.body, {
      state: "in_progress",
      environment_url: "https://example.test",
      auto_inactive: false,
    });
    assert.deepEqual(seen[2]?.body, {
      state: "failure",
      description: "it broke",
      environment_url: "https://example.test",
    });
    const first = seen.at(0);
    assert.ok(first !== undefined);
    assert.equal(first.headers.get("authorization"), "Bearer tok");
    assert.equal(
      first.headers.get("content-length"),
      String(Buffer.byteLength(JSON.stringify(first.body))),
    );
  });

  void it("says not recorded, and never throws, for a refusal, no answer or no repository", async () => {
    const refused = await startDeployment(
      target([new Response("{}", { status: 403 })]).t,
      { commit: "abc" },
    );
    assert.equal(refused.id, undefined);
    assert.match(refused.line, /deployments: write/);
    const down = await startDeployment(target([]).t, { commit: "abc" });
    assert.match(down.line, /no answer/);
    const none = target([], "");
    assert.match(
      (await startDeployment(none.t, { commit: "abc" })).line,
      /no DEPLOYMENTS_REPO/,
    );
    assert.equal(none.seen.length, 0);
    assert.match(
      await endDeployment(target([]).t, undefined, { state: "success" }),
      /wasn't started/,
    );
  });
});

void describe("findDeployment", () => {
  void it("finds the newest deployment of the commit to the host's environment", async () => {
    const { t, seen } = target([
      new Response(JSON.stringify([{ id: 9 }]), { status: 200 }),
    ]);
    assert.equal(await findDeployment(t, "abc"), 9);
    assert.equal(
      seen[0]?.url,
      "https://example.test/api/v3/repos/githost/githost/deployments?sha=abc&environment=example.test&per_page=1",
    );
    assert.equal(
      await findDeployment(
        target([new Response("[]", { status: 200 })]).t,
        "abc",
      ),
      undefined,
    );
  });

  void it("names --ref's branch where the branch is at the commit, and the commit where it moved on", async () => {
    const sha = "a".repeat(40);
    const branch = (at: string): Response =>
      Response.json({ name: "proposal/x/1", commit: { sha: at } });
    const at = target([branch(sha), created({ id: 3 }), created({ id: 1 })]);
    const started = await startDeployment(at.t, {
      commit: sha,
      ref: "proposal/x/1",
      only: "githost-engine",
    });
    assert.match(started.line, /deployment 3 \(proposal\/x\/1\)/);
    assert.equal(
      at.seen[0]?.url,
      "https://example.test/api/v3/repos/githost/githost/branches/proposal%2Fx%2F1",
    );
    assert.deepEqual(at.seen[1]?.body, {
      ref: "proposal/x/1",
      environment: "example.test",
      auto_merge: false,
      required_contexts: [],
      production_environment: true,
      description: "pnpm selfhost",
      payload: {
        tool: "pnpm selfhost",
        ref: "proposal/x/1",
        only: "githost-engine",
      },
    });
    const moved = target([
      branch("b".repeat(40)),
      created({ id: 4 }),
      created({ id: 1 }),
    ]);
    await startDeployment(moved.t, { commit: sha, ref: "proposal/x/1" });
    const asked = moved.seen.at(1)?.body;
    assert.ok(typeof asked === "object" && asked !== null && "ref" in asked);
    assert.equal(asked.ref, sha);
    const bySha = target([created({ id: 5 }), created({ id: 1 })]);
    await startDeployment(bySha.t, { commit: sha, ref: sha.slice(0, 12) });
    assert.equal(bySha.seen.length, 2);
  });
});
