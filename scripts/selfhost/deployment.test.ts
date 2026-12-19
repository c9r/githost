import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  begin,
  end,
  ENDINGS,
  find,
  heldEnding,
  rolledBackEnding,
  type Target,
} from "./deployment.ts";

interface Seen {
  readonly call: string;
  readonly token: string | undefined;
  readonly body: Record<string, unknown>;
}

/** A stand-in for the instance's API: `answer` by method and path, 201 with an id when it gives none. */
async function instance(
  fn: (t: Target, seen: Seen[]) => Promise<void>,
  answer: (call: string, n: number) => [number, unknown] | undefined = () =>
    undefined,
) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += String(d)));
    req.on("end", () => {
      const call = `${req.method} ${req.url}`;
      seen.push({
        call,
        token: req.headers.authorization,
        body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
      });
      const [status, body] = answer(call, seen.length) ?? [201, { id: 7 }];
      res.writeHead(status).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(
      {
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: "tok-selfhost-test",
        repo: "acme/site",
        sha: "a".repeat(40),
        environment: "production",
        description: "Every Worker",
        whole: true,
      },
      seen,
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const DEPLOYMENTS = "POST /api/v3/repos/acme/site/deployments";

void describe("a deploy's deployment", () => {
  void it("is made at the start, whatever the commit's checks say, and is under way", () =>
    instance(async (t, seen) => {
      const r = await begin(t);
      assert.equal(r.id, 7);
      assert.equal(r.line, "recorded on acme/site as deployment 7");
      assert.deepEqual(
        seen.map((s) => s.call),
        [DEPLOYMENTS, `${DEPLOYMENTS}/7/statuses`],
      );
      assert.equal(seen[0]!.token, "Bearer tok-selfhost-test");
      assert.equal(seen[0]!.body.ref, t.sha);
      assert.deepEqual(seen[0]!.body.required_contexts, []);
      assert.equal(seen[1]!.body.state, "in_progress");
    }));
  void it("says how it ended, and only a whole deploy replaces the one before", () =>
    instance(async (t, seen) => {
      await end(t, 7, heldEnding(true));
      await end({ ...t, whole: false }, 7, heldEnding(true));
      assert.deepEqual(
        seen.map((s) => [s.body.state, s.body.auto_inactive]),
        [
          ["success", true],
          ["success", false],
        ],
      );
    }));
  void it("is made at the end when the start couldn't: the repository hadn't the commit yet", () =>
    instance(
      async (t, seen) => {
        const r = await begin(t);
        assert.equal(r.id, undefined);
        assert.match(r.line, /HTTP 422: No ref found.*tried again at the end/);
        assert.match(
          await end(t, r.id, heldEnding(true)),
          /^deployment 7 on acme\/site: success/,
        );
        assert.equal(seen.length, 3);
      },
      (_, n) => (n === 1 ? [422, { message: "No ref found" }] : undefined),
    ));
  void it("that can't be recorded is a line, never a throw, and never the token", () =>
    instance(
      async (t) => {
        const lines = [
          (await begin(t)).line,
          await end(t, undefined, heldEnding(true)),
          await end(t, 7, heldEnding(true)),
          await end({ ...t, origin: "http://127.0.0.1:9" }, 7, ENDINGS.partway),
        ];
        assert.match(lines[0]!, /HTTP 403: Resource not accessible/);
        assert.match(lines[1]!, /^not recorded on acme\/site: HTTP 403/);
        assert.match(lines[2]!, /its end wasn't recorded \(HTTP 403/);
        assert.match(lines[3]!, /its end wasn't recorded \(no answer/);
        assert.equal(await find(t), undefined);
        for (const l of lines) assert.ok(!l.includes(t.token));
      },
      () => [403, { message: "Resource not accessible" }],
    ));
  void it("is found again by its commit, for --resume", () =>
    instance(
      async (t, seen) => {
        assert.equal(await find(t), 41);
        assert.equal(
          seen[0]!.call,
          `GET /api/v3/repos/acme/site/deployments?sha=${t.sha}&environment=production&per_page=1`,
        );
      },
      () => [200, [{ id: 41 }]],
    ));
  void it("says only what was checked", () => {
    assert.match(heldEnding(true).description, /a push and MCP worked$/);
    assert.match(heldEnding(false).description, /pushing wasn't checked$/);
  });
  void it("names a Worker a rollback left, within the API's 140 characters", () => {
    assert.equal(
      rolledBackEnding({ wentBack: ["gh-web"], stayed: [] }).description,
      "Rolled back: sign-in stopped working",
    );
    assert.match(
      rolledBackEnding({ wentBack: ["gh-web"], stayed: ["gh-repo"] })
        .description,
      /except gh-repo, still on this commit$/,
    );
    assert.match(
      rolledBackEnding({ wentBack: [], stayed: ["gh-repo"] }).description,
      /^Live, and sign-in stopped working/,
    );
    const many = Array.from({ length: 30 }, (_, i) => `gh-worker-${i}`);
    assert.equal(
      rolledBackEnding({ wentBack: ["gh-web"], stayed: many }).description
        .length,
      140,
    );
    for (const e of [
      ...Object.values(ENDINGS),
      heldEnding(true),
      heldEnding(false),
    ])
      assert.ok(e.description.length <= 140);
  });
  void it("has its end recorded by a process that's exiting on a failure, which keeps its exit code", () =>
    instance(async (t, seen) => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { endAtExit, ENDINGS } = await import(${JSON.stringify(join(import.meta.dirname, "deployment.ts"))});
           process.on("exit", () => process.stdout.write(endAtExit(JSON.parse(process.env.TARGET), 7, ENDINGS.partway)));
           process.exit(1);`,
        ],
        {
          env: { ...process.env, TARGET: JSON.stringify(t) },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      const code = await new Promise((r) => child.on("close", r));
      assert.equal(code, 1);
      assert.match(
        out,
        /^deployment 7 on acme\/site: failure, Stopped partway/,
      );
      assert.equal(seen[0]!.body.state, "failure");
    }));
});
