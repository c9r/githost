// The login rule: a new account or agent takes GitHub's rule, and a request may still name any
// login made before it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  loginShaped,
  validAgentName,
  validLogin,
} from "../src/account/names.ts";

void describe("logins", () => {
  void it("a new one is letters, digits and single hyphens, as on GitHub", () => {
    for (const ok of [
      "ada",
      "Ada",
      "a",
      "a1",
      "foo-bar",
      "a-b-c",
      "x".repeat(39),
    ])
      assert.ok(validLogin(ok), ok);
    for (const bad of [
      "foo_bar",
      "foo.bar",
      "foo--bar",
      "-foo",
      "foo-",
      "_foo",
      ".foo",
      "foo bar",
      "",
      "x".repeat(40),
      "settings",
    ])
      assert.ok(!validLogin(bad), bad);
  });

  void it("an agent's name takes the same rule", () => {
    assert.ok(validAgentName("review-bot"));
    for (const bad of ["review_bot", "review.bot", "review--bot", "repos"])
      assert.ok(!validAgentName(bad), bad);
  });

  void it("an agent's name is never one of the paths below a person in /users/<login>/", () => {
    // api's UNDER_USER and its other /users/<login>/<what> routes: `/users/ana/<what>` must stay
    // the person's route, never read as an agent `ana/<what>`.
    for (const what of [
      "sessions statuses timeline tokens retire repository_invitations adopt stop budget usage",
      "messages reach repos site_admin reassign followers starred",
    ]
      .join(" ")
      .split(" "))
      assert.ok(!validAgentName(what), what);
  });

  void it("a login made under the old rule is still one a request may name", () => {
    for (const old of ["foo_bar", "foo.bar", "acme/review_bot"])
      assert.ok(loginShaped(old), old);
  });
});
