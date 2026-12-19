// The file editor's unsent text (lib/edit-draft.ts) and its line endings (lib/repo/file-text.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Draft from "../src/lib/edit-draft.ts";
import { blobId, eolOf, toEditor, toFile } from "../src/lib/repo/file-text.ts";

function store() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}
const draft = (login: string, sent = false): Draft.Draft => ({
  login,
  base: "a".repeat(40),
  eol: "lf",
  name: "README.md",
  content: "typed\n",
  summary: "",
  description: "",
  sent,
});
const AT = "/ada/atlas/edit?ref=main&path=README.md";

void test("a draft is its writer's: nobody else is given it", () => {
  const s = store();
  Draft.keep(s, AT, draft("ada"));
  assert.deepEqual(Draft.kept(s, AT, "ada"), draft("ada"));
  assert.equal(Draft.kept(s, AT, "rex"), undefined);
});

void test("another account's page removes it; the same account's keeps it", () => {
  const s = store();
  Draft.keep(s, AT, draft("ada"));
  Draft.sweep(s, "ada", false);
  assert.equal(s.length, 1);
  Draft.sweep(s, "rex", false);
  assert.equal(s.length, 0);
});

void test("a commit removes what was sent for it, and no other draft", () => {
  const s = store();
  Draft.keep(s, AT, draft("ada", true));
  Draft.keep(s, "/ada/atlas/edit?ref=main&path=b", draft("ada"));
  Draft.sweep(s, "ada", true);
  assert.equal(Draft.kept(s, AT, "ada"), undefined);
  assert.equal(s.length, 1);
});

void test("signing out removes every draft and nothing else in the tab", () => {
  const s = store();
  s.setItem("githost:theme", "dark");
  Draft.keep(s, AT, draft("ada"));
  Draft.keep(s, "/x", draft("rex"));
  Draft.clear(s);
  assert.equal(s.length, 1);
  assert.equal(s.getItem("githost:theme"), "dark");
});

void test("a draft that isn't whole is not restored", () => {
  const s = store();
  s.setItem(`githost:edit:${AT}`, '{"login":"ada","sent":false}');
  assert.equal(Draft.kept(s, AT, "ada"), undefined);
});

void test("a file keeps its line endings through the editor", () => {
  for (const file of ["a\r\nb\r\n", "a\nb\n", "a\r\nb", "", "one line"]) {
    const { eol, mixed } = eolOf(file);
    assert.equal(mixed, false);
    // A browser posts CRLF whatever the file had.
    const posted = toEditor(file).replace(/\n/g, "\r\n");
    assert.equal(toFile(posted, eol), file);
  }
  assert.deepEqual(eolOf("a\r\nb\r\nc\n"), { eol: "crlf", mixed: true });
  assert.equal(eolOf("a\rb\n").mixed, true);
});

void test("blobId is git's id for the bytes", async () => {
  assert.equal(
    await blobId(new TextEncoder().encode("hello\n")),
    "ce013625030ba8dba906f756967f9e9ca394464a",
  );
});
