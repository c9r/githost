// What the notifications page calls a thread's subject: a record file with no number is a file,
// and one with a number is an issue file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askOf, filePathOf } from "../src/lib/inbox/subject.ts";

void test("a record file with no number is a file, by its path", () => {
  assert.equal(
    filePathOf({
      type: "File",
      url: "https://githost.test/repos/3/record/file?path=notes%2Fpausing-a-check.md",
    }),
    "notes/pausing-a-check.md",
  );
});

void test("an issue file, an issue and a file with no path are not files", () => {
  assert.equal(
    filePathOf({
      type: "File",
      url: "https://githost.test/repos/3/issues/7",
    }),
    null,
  );
  assert.equal(
    filePathOf({
      type: "Issue",
      url: "https://githost.test/repos/3/issues/8",
    }),
    null,
  );
  assert.equal(
    filePathOf({
      type: "File",
      url: "https://githost.test/repos/3/record/file",
    }),
    null,
  );
  assert.equal(filePathOf({ type: "File", url: null }), null);
});

void test("a notice about an agent offers the act its link opens", () => {
  const at = (html_url: string) => askOf({ type: "AccountNotice", html_url });
  assert.equal(at("/settings/runners#claude"), "Sign it in again");
  assert.equal(at("/agents/mona/scout?tab=sessions&fund=1#fund"), "Fund");
  assert.equal(at("/agents/mona/scout?tab=sessions&start=1"), "Start it again");
  assert.equal(at("/agents/mona/scout"), undefined);
  assert.equal(at("/search?type=issues&q=is%3Aopen"), "See your open work");
  assert.equal(
    askOf({ type: "Issue", html_url: "/agents/a?start=1" }),
    undefined,
  );
});
