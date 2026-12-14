// Convert to issue (lib/checklist.ts): unticked lines read from the text as written, paired in
// order with the rendered boxes, and never a form when they don't pair one for one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { uncheckedItems, withConvert } from "../src/lib/checklist.ts";

void test("unticked items, as written and trimmed; ticked ones, links and fenced lines aren't", () => {
  const md = [
    "# Launch",
    "",
    "- [ ] Write the **copy**",
    "- [x] Pick a date",
    "  * [ ]   Nested one  ",
    "1. [ ] Numbered",
    "- [Ship it](ship-it.md)",
    "```",
    "- [ ] in code",
    "```",
    "~~~~",
    "- [ ] in tildes",
    "```",
    "- [ ] still in tildes",
    "~~~~",
    "- [ ] after",
  ].join("\n");
  assert.deepEqual(uncheckedItems(md), [
    "Write the **copy**",
    "Nested one",
    "Numbered",
    "after",
  ]);
});

const box = '<input type="checkbox" disabled="">';
const ticked = '<input type="checkbox" disabled="" checked="">';
const form = (_item: string, v: string) => `<form value="${v}"></form>`;

void test("a form after each unticked box's label, in order, its line escaped", () => {
  const html = `<ul><li><label>${box} Write the <strong>copy</strong></label></li><li><label>${ticked} Pick</label></li><li><label>${box} A &lt;b&gt; "q"</label><ul><li>x</li></ul></li></ul>`;
  assert.equal(
    withConvert(html, ["Write the **copy**", 'A <b> "q"'], form),
    `<ul><li><label>${box} Write the <strong>copy</strong></label><form value="Write the **copy**"></form></li><li><label>${ticked} Pick</label></li><li><label>${box} A &lt;b&gt; "q"</label><form value="A &lt;b&gt; &quot;q&quot;"></form><ul><li>x</li></ul></li></ul>`,
  );
});

void test("no form at all when the lines and boxes don't pair one for one", () => {
  const html = `<ul><li><label>${box} One</label></li><li><label>${box} Two</label></li></ul>`;
  assert.equal(withConvert(html, ["One"], form), html);
  assert.equal(withConvert(html, [], form), html);
  assert.equal(withConvert("<p>none</p>", [], form), "<p>none</p>");
});
