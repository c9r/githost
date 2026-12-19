// lib/live-page.ts: an open page written over with itself, read again.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { update } from "../src/lib/live-page.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: { document: Document } };
};

const doc = (body: string): Document => new JSDOM(body).window.document;
const page = (inner: string, live = true): string =>
  `<div data-live-page${live ? " data-live" : ""}><p id="note">Canceling.</p><div data-live-part="run">${inner}</div></div>`;
const one = (d: Document, sel: string): Element => {
  const el = d.querySelector(sel);
  assert.ok(el !== null, sel);
  return el;
};

void test("what changed is written; nodes that can stay do, and what isn't a part is left", () => {
  const d = doc(
    page(`<ul><li class="q"><a href="/1">build</a> queued</li></ul>`),
  );
  const link = one(d, "a");
  const read = doc(
    page(
      `<ul><li class="ok"><a href="/1">build</a> 4s</li><li><a href="/2">test</a> queued</li></ul>`,
    ).replace("Canceling.", "other"),
  );
  assert.equal(update(d, read), true);
  assert.equal(one(d, "a"), link);
  assert.equal(one(d, "li").className, "ok");
  assert.equal(one(d, "ul").textContent, "build 4stest queued");
  assert.equal(one(d, "#note").textContent, "Canceling.");
});

void test("what went is removed", () => {
  const d = doc(page("<p>a</p><p>b</p>"));
  update(d, doc(page("<p>a</p>")));
  assert.equal(one(d, "[data-live-part]").innerHTML, "<p>a</p>");
});

void test("the focused control keeps focus while it stays the same control", () => {
  const form = (words: string): string =>
    `<form data-live-key="cancel"><button>${words}</button></form>`;
  const d = doc(page(form("Cancel run")));
  const button = one(d, "button") as HTMLButtonElement;
  button.focus();
  update(d, doc(page(form("Canceling…"))));
  assert.equal(d.activeElement, button);
  assert.equal(button.textContent, "Canceling…");
});

void test("Cancel never becomes Re-run in place: the old button is out of the page", () => {
  const form = (k: string): string =>
    `<form data-live-key="${k}"><input type="hidden" name="action" value="${k}"><button>${k}</button></form>`;
  const d = doc(page(form("cancel")));
  const cancel = one(d, "button");
  assert.equal(update(d, doc(page(form("rerun"), false))), false);
  assert.equal(cancel.isConnected, false);
  const was = cancel.closest("form");
  assert.equal(was?.querySelector("input")?.value, "cancel");
  assert.equal(one(d, "input").getAttribute("value"), "rerun");
});

void test("an answer that isn't the page writes nothing", () => {
  const d = doc(page("<p>a</p>"));
  assert.equal(update(d, doc("<h1>Sign in</h1>")), null);
  assert.equal(one(d, "[data-live-part]").innerHTML, "<p>a</p>");
});
