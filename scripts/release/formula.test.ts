import { test } from "node:test";
import assert from "node:assert/strict";
import { formula } from "./formula.ts";

const sums = {
  "aarch64-apple-darwin": "a".repeat(64),
  "x86_64-apple-darwin": "b".repeat(64),
  "aarch64-unknown-linux-musl": "c".repeat(64),
  "x86_64-unknown-linux-musl": "d".repeat(64),
};

test("each kind of computer gets its own archive and sum", () => {
  const f = formula("githost-runner", "0.1.0", sums);
  assert.match(f, /^class GithostRunner < Formula$/m);
  const at =
    "https://github.com/githostai/githost/releases/download/runner-v0.1.0";
  for (const [os, cpu, target] of [
    ["macos", "arm", "aarch64-apple-darwin"],
    ["macos", "intel", "x86_64-apple-darwin"],
    ["linux", "arm", "aarch64-unknown-linux-musl"],
    ["linux", "intel", "x86_64-unknown-linux-musl"],
  ] as const) {
    const part = f.slice(f.indexOf(`on_${os} do`));
    const block = part.slice(part.indexOf(`on_${cpu} do`)).split("end")[0];
    assert.ok(
      block?.includes(`"${at}/githost-runner-0.1.0-${target}.tar.gz"`),
      target,
    );
    assert.ok(block?.includes(`"${sums[target]}"`), target);
  }
});

test("it says what to do next, and tries the version it installed", () => {
  const f = formula("githost-runner", "0.1.0", sums);
  assert.match(f, /^\s+Next, at a terminal: githost-runner join$/m);
  assert.match(f, /run githost-runner leave/);
  assert.ok(
    f.includes(
      'assert_equal "githost-runner #{version}", shell_output("#{bin}/githost-runner --version").strip',
    ),
  );
});

test("nothing but a plain name, version and sum gets into it", () => {
  assert.throws(() => formula('x"; system("x")', "0.1.0", sums), /name/);
  assert.throws(() => formula("githost-runner", "v0.1.0", sums), /version/);
  assert.throws(
    () =>
      formula("githost-runner", "0.1.0", {
        ...sums,
        "x86_64-apple-darwin": "",
      }),
    /x86_64-apple-darwin/,
  );
});
