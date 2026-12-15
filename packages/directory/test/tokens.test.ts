// The TypeScript tokenizer against FTS5's own, `unicode61 remove_diacritics 2`: every codepoint
// alone between two x's, and whole names as people write them.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { tokenCount, tokenize } from "../src/tokens.ts";

function fts(): {
  index: (docs: readonly string[]) => void;
  tokens: () => Map<number, string[]>;
} {
  const d = new DatabaseSync(":memory:");
  d.exec(
    "CREATE VIRTUAL TABLE t USING fts5(a, tokenize='unicode61 remove_diacritics 2'); " +
      "CREATE VIRTUAL TABLE tv USING fts5vocab(t, 'instance');",
  );
  return {
    index(docs) {
      const insert = d.prepare("INSERT INTO t (rowid, a) VALUES (?, ?)");
      d.exec("BEGIN");
      docs.forEach((doc, i) => insert.run(i + 1, doc));
      d.exec("COMMIT");
    },
    tokens() {
      const out = new Map<number, string[]>();
      const rows = d
        .prepare("SELECT doc, term FROM tv ORDER BY doc, col, offset")
        .all();
      for (const r of rows) {
        const doc = Number(r["doc"]) - 1;
        const list = out.get(doc) ?? [];
        list.push(String(r["term"]));
        out.set(doc, list);
      }
      return out;
    },
  };
}

void describe("tokenize", () => {
  void it("makes FTS5's tokens of every codepoint", () => {
    const docs: string[] = [];
    for (let c = 0; c < 0x110000; c++)
      docs.push(
        c >= 0xd800 && c <= 0xdfff ? "x" : "x" + String.fromCodePoint(c) + "x",
      );
    const store = fts();
    store.index(docs);
    const theirs = store.tokens();
    const wrong: string[] = [];
    docs.forEach((doc, i) => {
      const want = theirs.get(i) ?? [];
      const got = tokenize(doc);
      if (got.join(" ") !== want.join(" "))
        wrong.push(
          i.toString(16) + ": " + got.join(" ") + " ≠ " + want.join(" "),
        );
    });
    assert.deepEqual(wrong.slice(0, 20), []);
  });

  void it("makes FTS5's tokens of names and descriptions", () => {
    const docs = [
      "githost",
      "Hello-World_2",
      "my.repo",
      "Crème Brûlée: a café for élan",
      "ǅemo İstanbul STRASSE straße",
      "Ωmega σίσυφος ΣΊΣΥΦΟΣ",
      "日本語のリポジトリ",
      "naïve éx ́ only",
      "emoji 🚀 rocket🚀ship",
      "",
      "   ",
      "tab\tnew\nline",
      "𐐀𐐨 deseret",
    ];
    const store = fts();
    store.index(docs);
    const theirs = store.tokens();
    docs.forEach((doc, i) => {
      assert.deepEqual(tokenize(doc), theirs.get(i) ?? [], JSON.stringify(doc));
    });
  });

  void it("counts tokens, none for no text", () => {
    assert.equal(tokenCount("Hello-World_2"), 3);
    assert.equal(tokenCount(""), 0);
    assert.equal(tokenCount(null), 0);
    assert.equal(tokenCount(undefined), 0);
  });
});
