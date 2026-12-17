// Where the sign-in page says it will take someone back to, in words; a path it doesn't know (or
// one a crafted link wrote) stays a path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { placeOf } from "../src/lib/place.ts";

void test("the places sign-in returns people to, in words", () => {
  const cases: [string, string | undefined][] = [
    ["/", "Home"],
    ["/new", "a new repository"],
    ["/-/front", "the front page"],
    ["/login/device", "approving a device"],
    ["/connect?client_id=x", "connecting an app"],
    ["/notifications/12", "your notifications"],
    ["/settings/tokens", "your settings"],
    ["/agents", "Agents"],
    ["/agents/githost/door", "githost/door"],
    ["/agents/ines", "ines"],
    ["/agents/ines/sessions", "ines"],
    ["/githost", "githost"],
    ["/githost/program", "githost/program"],
    ["/githost/program/", "githost/program"],
    ["/githost/program/issues/393", "issue #393 in githost/program"],
    ["/githost/program/issues/393#c4", "issue #393 in githost/program"],
    ["/githost/githost/pull/80/files", "pull request #80 in githost/githost"],
    ["/githost/program/issues/new", "a new issue in githost/program"],
    ["/githost/program/standing", "Standing in githost/program"],
    ["/githost/program/blob?path=README.md", "githost/program"],
    ["/orgs/githost/people", undefined],
    ["/-/docs-missing", undefined],
    ["/a%20sentence%20of%20its%20own/x", undefined],
  ];
  const reserved = new Set(["-", "orgs", "settings", "agents", "new"]);
  for (const [path, want] of cases)
    assert.equal(placeOf(path, reserved), want, path);
});
