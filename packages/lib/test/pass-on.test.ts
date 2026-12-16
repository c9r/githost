// Naming work an answer may reach (src/pass-on.ts): the forms a person or an agent writes, read the
// same way, and the comment left on work in another repository.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { namedWork, passedOnComment } from "../src/pass-on.ts";

const HERE = "acme/app";

void describe("namedWork", () => {
  void it("reads a number as work in the decision's repository", () => {
    assert.deepEqual(namedWork("#12", HERE), {
      kind: "work",
      repo: null,
      number: 12,
    });
    assert.deepEqual(namedWork(" 12 ", HERE), {
      kind: "work",
      repo: null,
      number: 12,
    });
  });

  void it("reads owner/name#n as work in that repository", () => {
    assert.deepEqual(namedWork("sol/widget#3", HERE), {
      kind: "work",
      repo: "sol/widget",
      number: 3,
    });
  });

  void it("reads a pull request's or issue's address, whole or from its path", () => {
    assert.deepEqual(namedWork("https://githost.ai/sol/widget/pull/3", HERE), {
      kind: "work",
      repo: "sol/widget",
      number: 3,
    });
    assert.deepEqual(namedWork("/sol/widget/issues/7#issuecomment-1", HERE), {
      kind: "work",
      repo: "sol/widget",
      number: 7,
    });
    assert.deepEqual(
      namedWork("https://githost.ai/sol/widget/pull/3/files?w=1", HERE),
      { kind: "work", repo: "sol/widget", number: 3 },
    );
  });

  void it("takes the decision's own repository, in any case, as here", () => {
    assert.deepEqual(namedWork("Acme/App#5", HERE), {
      kind: "work",
      repo: null,
      number: 5,
    });
    assert.deepEqual(namedWork("https://githost.ai/acme/app/pull/5", HERE), {
      kind: "work",
      repo: null,
      number: 5,
    });
  });

  void it("reads a login, an agent's or a person's, as the account doing the work", () => {
    assert.deepEqual(namedWork("@sol/widget-dev", HERE), {
      kind: "account",
      login: "sol/widget-dev",
    });
    assert.deepEqual(namedWork("ines", HERE), {
      kind: "account",
      login: "ines",
    });
  });

  void it("says what it takes for anything else", () => {
    for (const t of [
      "",
      "#0",
      "a b",
      "https://githost.ai/sol/widget/tree/main",
      "sol/widget#x",
    ])
      assert.equal(typeof namedWork(t, HERE), "string", t);
  });
});

void describe("passedOnComment", () => {
  void it("names whose work it is when the comment is all that tells them", () => {
    assert.equal(
      passedOnComment(null, "It counts open outages.", "sol/widget-dev"),
      "@sol/widget-dev Something this may rest on has been answered: It counts open outages.",
    );
  });

  void it("links the answer only when its page can be given", () => {
    assert.equal(
      passedOnComment(
        "https://githost.ai/acme/app/decisions/pause.md",
        "The widget counts open outages.",
      ),
      "[An answer](https://githost.ai/acme/app/decisions/pause.md) may reach here: The widget counts open outages.",
    );
    assert.equal(
      passedOnComment(null, "The widget counts open outages."),
      "Something this may rest on has been answered: The widget counts open outages.",
    );
  });
});
