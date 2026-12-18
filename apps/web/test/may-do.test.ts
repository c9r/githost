// What an agent's page says it may do, from the grant auth holds (lib/account/may-do.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAY_REPOS,
  mayDo,
  mayDoRepos,
  type MayDoRead,
} from "../src/lib/account/may-do.ts";

const NOW = Date.UTC(2026, 11, 18);
type Answer = Exclude<MayDoRead, "unread" | null>;
type Covers = NonNullable<Answer["covers"]>;

const FULL: Covers = {
  scopes: { contents: "write", metadata: "read" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const answer = (covers: Covers | null): Answer => ({
  grant: covers,
  version: 1,
  covers,
  chosen: null,
});
const name = (id: number) => (id < 100 ? `ada/r${String(id)}` : undefined);
const shown = (read: MayDoRead) => {
  const m = mayDo(read, name, NOW);
  assert.ok(m !== null && m !== "unread");
  return m;
};
const words = (covers: Covers | null) =>
  shown(answer(covers)).map((m) => m.words);

void test("a failed read stays a failed read, and a refusal shows nothing", () => {
  assert.equal(mayDo("unread", name, NOW), "unread");
  assert.equal(mayDo(null, name, NOW), null);
});

void test("with no ceiling, its roles decide, and no limit is claimed or denied", () => {
  assert.deepEqual(words(null), [
    "Does whatever its role allows in each of",
  ]);
});

void test("an organization's agent with no grant set reads as what it covers, not as unlimited", () => {
  const m = mayDo(
    {
      ...answer({ ...FULL, scopes: { metadata: "read", contents: "read" } }),
      grant: null,
    },
    name,
    NOW,
  );
  assert.ok(Array.isArray(m));
  assert.equal(m[0]?.words, "Can read metadata and contents, and not change them");
});

void test("a grant that has ended says only that: nothing else it says is true any more", () => {
  const m = shown(answer({ ...FULL, expiresAt: NOW, refs: ["refs/heads/x"] }));
  assert.equal(m.length, 1);
  assert.match(m[0]?.words ?? "", /^githost refuses every request it makes as itself: its access ended on$/);
  assert.equal(m[0]?.on, NOW);
});

void test("a grant that will end says when", () => {
  const last = shown(answer({ ...FULL, expiresAt: NOW + 1 })).at(-1);
  assert.equal(last?.on, NOW + 1);
});

void test("a grant of nothing says it can't act", () => {
  assert.deepEqual(words({ ...FULL, scopes: {}, repos: [] }), [
    "Has no permissions until its access is set",
  ]);
});

void test("its repositories are named where the viewer reads them, and the rest only counted", () => {
  const some = shown(answer({ ...FULL, repos: [1, 2, 100] })).find(
    (m) => m.words === "Works only in",
  );
  assert.deepEqual(some?.repos, ["ada/r1", "ada/r2"]);
  assert.equal(some?.more, 1);
  const none = words({ ...FULL, repos: [100] });
  assert.ok(
    none.includes("Works only in 1 repository, which isn't shown to you"),
  );
});

void test("a long list names the first MAY_REPOS and counts the rest", () => {
  const read = answer({
    ...FULL,
    repos: Array.from({ length: MAY_REPOS + 5 }, (_, i) => i + 1),
  });
  assert.equal(mayDoRepos(read).length, MAY_REPOS);
  const m = shown(read).find((x) => x.words === "Works only in");
  assert.equal(m?.repos.length, MAY_REPOS);
  assert.equal(m?.more, 5);
});

void test("limits on refs and folders are said as they're written; no limit says nothing", () => {
  const m = shown(
    answer({ ...FULL, refs: ["refs/heads/agent/*"], paths: ["docs/"] }),
  );
  assert.deepEqual(
    m.filter((x) => x.code.length > 0).map((x) => [x.words, x.code]),
    [
      ["Pushes only to", ["refs/heads/agent/*"]],
      ["Changes only", ["docs/"]],
    ],
  );
  assert.ok(!words(FULL).some((w) => /^(Pushes|Changes)/.test(w)));
});

void test("a permission the page has no label for is still said", () => {
  assert.equal(
    words({ ...FULL, scopes: { new_thing: "write" } })[0],
    "Can read and change new thing",
  );
});
