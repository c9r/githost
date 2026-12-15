import assert from "node:assert/strict";
import { test } from "node:test";
import { gitIdentity } from "../src/git-identity.ts";

void test("a person's identity is their login at the host's noreply address", () => {
  assert.deepEqual(gitIdentity("mona", 101, "https://Git.Example.com:8443"), {
    name: "mona",
    email: "101+mona@noreply.git.example.com",
  });
});

void test("a scoped agent keeps its / in the name and has . for it in the email", () => {
  assert.deepEqual(gitIdentity("mona/scout", 7, "https://githost.test"), {
    name: "mona/scout",
    email: "7+mona.scout@noreply.githost.test",
  });
});

void test("no origin, or a malformed one, is localhost", () => {
  for (const origin of ["", "  ", "not a url"])
    assert.equal(
      gitIdentity("mona", 101, origin).email,
      "101+mona@noreply.localhost",
    );
});
