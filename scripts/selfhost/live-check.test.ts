import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  type Checked,
  endCheckFailure,
  toolAnswer,
  untilAllPass,
  whoamiCommit,
} from "./live-check.ts";

const rpc = (result: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result });

void describe("toolAnswer", () => {
  void it("takes a tool's text", () => {
    assert.deepEqual(
      toolAnswer(200, rpc({ content: [{ type: "text", text: "hi" }] })),
      { ok: true, text: "hi" },
    );
  });
  void it("refuses a tool's error, an RPC error and an HTTP failure", () => {
    const tool = toolAnswer(
      200,
      rpc({ isError: true, content: [{ type: "text", text: "403 no" }] }),
    );
    assert.deepEqual(tool, { ok: false, detail: "403 no" });
    const error = toolAnswer(
      200,
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -1 } }),
    );
    assert.equal(error.ok, false);
    const http = toolAnswer(500, "internal error.");
    assert.deepEqual(http, { ok: false, detail: "HTTP 500: internal error." });
  });
});

void describe("whoamiCommit", () => {
  void it("reads githost.commit", () => {
    const text = JSON.stringify({
      login: "a",
      githost: { commit: "47f5e556b6d6" },
    });
    assert.equal(whoamiCommit(text), "47f5e556b6d6");
  });
  void it("is undefined without one", () => {
    assert.equal(whoamiCommit("{}"), undefined);
    assert.equal(whoamiCommit("not json"), undefined);
  });
});

void describe("untilAllPass", () => {
  const check = (ok: boolean): Checked => ({ name: "push", ok, detail: "" });

  void it("tries again until every check passes", async () => {
    const rounds = [[check(false)], [check(false)], [check(true)]];
    let clock = 0;
    const said: string[] = [];
    const r = await untilAllPass(async () => rounds.shift() ?? [], {
      deadline: 1_000,
      everyMs: 100,
      say: (line) => said.push(line),
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
    });
    assert.equal(r.passed, true);
    assert.equal(said.length, 2);
  });

  void it("gives up at the deadline", async () => {
    let clock = 0;
    const r = await untilAllPass(async () => [check(false)], {
      deadline: 250,
      everyMs: 100,
      say: () => {},
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
    });
    assert.equal(r.passed, false);
    assert.equal(clock, 200);
  });
});

void describe("endCheckFailure", () => {
  const push: Checked = { name: "git push", ok: false, detail: "HTTP 500" };
  const told = (
    pushBefore: Checked | undefined,
    last = [push],
    leftOut: string[] = [],
  ) =>
    endCheckFailure({
      host: "git.example.com",
      repo: "acme/check",
      commit: "abc123",
      last,
      pushBefore,
      goBack: [["workers", "deployments", "create", "--versions", '[{"a":1}]']],
      leftOut,
      env: { CLOUDFLARE_AUTH_PROFILE: "githost" },
    });
  const back = `CLOUDFLARE_AUTH_PROFILE=githost pnpm --dir apps/api exec cf workers deployments create --versions '[{"a":1}]'`;

  void it("says to go back, with the commands, when the push worked before the upload", () => {
    const m = told({ name: "git push", ok: true, detail: "" });
    assert.match(
      m,
      /abc123 is live.*\n {2}git push: HTTP 500\nNothing was rolled back/,
    );
    assert.match(m, /go back now/);
    assert.ok(m.includes(back));
    assert.ok(!m.includes("don't cover"));
  });
  void it("names the Workers the commands leave out, and what to do, before the commands", () => {
    const m = told(
      { name: "git push", ok: true, detail: "" },
      [push],
      ["gh-repo", "gh-git"],
    );
    const warned = m.indexOf("These commands don't cover gh-repo, gh-git:");
    assert.ok(warned !== -1 && warned < m.indexOf(back));
    assert.match(m, /leave the instance on two/);
    for (const worker of ["gh-repo", "gh-git"])
      assert.ok(m.includes(`cf workers deployments list --worker ${worker}\n`));
  });
  void it("doesn't say to go back when the push already failed before it", () => {
    const m = told({ name: "git push", ok: false, detail: "HTTP 403" });
    assert.match(m, /already failed before the upload \(HTTP 403\)/);
    assert.ok(!m.includes(back));
  });
  void it("asks for a push by hand first when none was tried before (--resume)", () => {
    const m = told(undefined);
    assert.match(m, /No push was tried before the upload/);
    assert.ok(m.includes(back));
  });
  void it("doesn't blame pushes when only MCP fails", () => {
    const m = told({ name: "git push", ok: true, detail: "" }, [
      { name: "git push", ok: true, detail: "" },
      { name: "MCP write", ok: false, detail: "403 no" },
    ]);
    assert.match(m, /A push works\./);
    assert.ok(!/go back now/.test(m));
  });
});
