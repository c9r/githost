import assert from "node:assert/strict";
import { test } from "node:test";
import { readmeHtml, safeHref } from "../src/lib/projects/readme.ts";

void test("a README is Markdown, its headings under the page's, and none when it's blank", () => {
  const html = readmeHtml("# Tools\n\nAsk **ada**.\n\n- [x] one\n- two") ?? "";
  assert.match(html, /<h2>Tools<\/h2>/);
  assert.match(html, /<strong>ada<\/strong>/);
  assert.match(html, /☑ /);
  assert.equal(readmeHtml(" \n"), undefined);
  assert.equal(readmeHtml(null), undefined);
});

void test("nothing in a README becomes markup, a script or a call of its own", () => {
  const html =
    readmeHtml(
      [
        "<script>alert(1)</script>",
        "a <img src=x onerror=alert(1)> b",
        "[x](javascript:alert(1))",
        "[x](JaVa\tScript:alert(1))",
        "[x](data:text/html,hi)",
        '[x](https://a.example/"onmouseover="alert(1))',
        "![shot](https://a.example/t.png)",
        "```html\n<b>hi</b>\n```",
        "`<i>`",
        "<javascript:alert(1)>",
        "| <u>a</u> |\n| - |\n| <svg onload=alert(1)> |",
      ].join("\n\n"),
    ) ?? "";
  const tags = [...html.matchAll(/<([a-z0-9]+)([^>]*)>/g)];
  const plain = new Set("p a pre code table thead tbody tr th td".split(" "));
  for (const [whole, tag, attrs] of tags) {
    assert.ok(plain.has(tag ?? ""), whole);
    assert.doesNotMatch(
      (attrs ?? "").replace(/"[^"]*"/g, '""'),
      /\bon|src|style/i,
      whole,
    );
  }
  for (const [, href] of html.matchAll(/href="([^"]*)"/g))
    assert.match(href ?? "", /^https:\/\/a\.example\//);
  assert.match(html, /&lt;script&gt;/);
});

void test("a link goes to http, https, mailto or this site", () => {
  assert.equal(safeHref("/acme/tools"), "/acme/tools");
  assert.equal(safeHref("mailto:a@b.example"), "mailto:a@b.example");
  assert.equal(safeHref("https://a.example/x"), "https://a.example/x");
  for (const bad of [
    "javascript:alert(1)",
    " javascript:1",
    "vbscript:x",
    "data:,x",
    "file:///etc",
    "http://[",
  ])
    assert.equal(safeHref(bad), undefined, bad);
});
