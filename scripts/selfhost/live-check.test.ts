import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  type Checked,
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
