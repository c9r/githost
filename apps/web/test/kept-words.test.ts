// What a form's post keeps when it isn't saved (src/lib/kept-words.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import {
  NOT_PROSE,
  PROSE,
  keepable,
  refusalOf,
  showsWords,
  wordsOf,
} from "../src/lib/kept-words.ts";

void test("a comment's words are shown, and the rest of its form is carried", () => {
  assert.deepEqual(
    wordsOf([
      ["action", "comment"],
      ["body", "Seen in Lyon."],
      ["kept_as", "7"],
    ])?.fields,
    [
      { name: "action", value: "comment", as: "hidden" },
      { name: "body", value: "Seen in Lyon.", as: "prose" },
    ],
  );
});

void test("a form nobody wrote in, a reaction and a secret keep nothing", () => {
  assert.equal(
    wordsOf([
      ["action", "close"],
      ["body", " \r\n"],
    ]),
    null,
  );
  assert.equal(
    wordsOf([
      ["action", "react"],
      ["content", "heart"],
    ]),
    null,
  );
  assert.equal(
    wordsOf([
      ["name", "KEY"],
      ["value", "s3cret"],
    ]),
    null,
  );
  assert.equal(wordsOf([["title", "Only a title"]]), null);
});

void test("a secret beside the words is left out, and said to be", () => {
  const kept = wordsOf([
    ["value", "s3cret"],
    ["note", "For the importer"],
  ]);
  assert.equal(kept?.secret, true);
  assert.ok(!JSON.stringify(kept).includes("s3cret"));
});

const post = (headers: Record<string, string>, method = "POST") =>
  new Request("https://githost.example/a/b/issues/1", {
    method,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": "20",
      ...headers,
    },
  });

void test("only a browser's own form is read: not a script's fetch, an upload or a huge post", () => {
  const nav = { "sec-fetch-dest": "document" };
  assert.equal(keepable(post(nav)), true);
  assert.equal(keepable(post(nav, "GET")), false);
  assert.equal(keepable(post({ "sec-fetch-dest": "empty" })), false);
  assert.equal(keepable(post({})), false);
  assert.equal(
    keepable(
      post({ ...nav, "content-type": "multipart/form-data; boundary=x" }),
    ),
    false,
  );
  assert.equal(keepable(post({ ...nav, "content-length": "2000001" })), false);
});

const from = new URL("https://githost.example/a/b/issues/1");
const fields =
  wordsOf([["body", 'It\'s "late" in Lyon & beyond.']])?.fields ?? [];
const to = (location: string, status = 303) =>
  new Response(null, { status, headers: { location } });
const page = (html: string, status: number) =>
  new Response(html, { status, headers: { "content-type": "text/html" } });

void test("a refused redirect gives its reason, and the way back without it", async () => {
  const r = await refusalOf(
    to("/a/b/issues/1?page=2&failed=Too+long.#end"),
    undefined,
    from,
    fields,
  );
  assert.equal(r?.why, "Too long.");
  assert.equal(r.back, "/a/b/issues/1?page=2#end");
});

void test("a post sent to sign in is signed out", async () => {
  const r = await refusalOf(
    to("/signin?next=%2Fa&again=1"),
    undefined,
    from,
    fields,
  );
  assert.equal(r?.signedOut, true);
  assert.equal(r.status, 401);
});

void test("saved, part saved, or gone elsewhere: nothing to keep", async () => {
  for (const res of [
    to("/a/b/issues/1?done=Saved."),
    to("/a/b/issues/1?done=Commented.&failed=Not+closed."),
    to("https://elsewhere.example/?failed=x"),
    page("", 200),
  ])
    assert.equal(await refusalOf(res, undefined, from, fields), null);
});

void test("an error page drops the words; a form drawn again with them keeps them itself", async () => {
  for (const status of [403, 404, 429, 500])
    assert.equal(
      (await refusalOf(page("<h1>No</h1>", status), undefined, from, fields))
        ?.status,
      status,
    );
  const again =
    "<textarea>It&#39;s &quot;late&quot; in Lyon &amp; beyond.</textarea>";
  assert.ok(showsWords(again, fields));
  assert.equal(
    await refusalOf(page(again, 422), undefined, from, fields),
    null,
  );
  assert.equal(
    (await refusalOf(null, new Error("x"), from, fields))?.status,
    500,
  );
});

void test("words that are all quotes and brackets aren't taken as shown", () => {
  const marks = wordsOf([["body", '<>\n""']])?.fields ?? [];
  assert.equal(showsWords("<h1>No</h1>", marks), false);
});

void test("a deploy's changeover says it's updating; a service's refusal says which", async () => {
  const updating = await refusalOf(
    page("", 503),
    undefined,
    from,
    fields,
    true,
  );
  assert.equal(updating?.status, 503);
  assert.match(updating.why, /updating, so this wasn't saved/);
  for (const status of [403, 404])
    assert.equal(
      (await refusalOf(null, { status }, from, fields))?.status,
      status,
    );
});

void test("a description an edit didn't touch isn't something they wrote", () => {
  const edit = (body: string) =>
    wordsOf([
      ["title", "New"],
      ["title_was", "Old"],
      ["body", body],
      ["body_was", "As it\nwas"],
    ]);
  assert.equal(edit("As it\r\nwas"), null);
  assert.equal(
    edit("Changed")?.fields.find((f) => f.name === "body")?.as,
    "prose",
  );
});

void test("every text area's words are kept, or said here not to be prose", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const names = new Map<string, string>();
  for (const file of globSync("**/*.{astro,tsx}", { cwd: src }))
    for (const [area] of readFileSync(src + file, "utf8").matchAll(
      /<textarea[^>]*/g,
    )) {
      const name = /\sname="([^"]+)"/.exec(area)?.[1];
      if (name !== undefined) names.set(name, file);
    }
  assert.ok(names.size > 10, "found the text areas");
  for (const [name, file] of names)
    assert.ok(
      PROSE.has(name) !== NOT_PROSE.has(name),
      `${file}: a text area named ${name}. Add it to PROSE in lib/kept-words.ts if people write prose in it, or to NOT_PROSE if they don't`,
    );
});
