import assert from "node:assert/strict";
import { test } from "node:test";
import { dockerProblem } from "./build-image.ts";

/** A docker whose commands exit as `codes` says, by their first argument; asked, in order. */
const docker = (codes: Record<string, number | null>) => {
  const asked: string[] = [];
  const status = (args: string[]) => {
    asked.push(args.join(" "));
    const first = args[0]!;
    return first in codes ? (codes[first] ?? null) : 0;
  };
  return { asked, status };
};

void test("a running Docker with buildx can build", () => {
  const d = docker({});
  assert.equal(dockerProblem(d.status), null);
  assert.deepEqual(d.asked, ["info", "buildx version"]);
});

void test("no Docker, or one not running, is said before buildx is asked about", () => {
  for (const code of [null, 1]) {
    const d = docker({ info: code });
    assert.match(dockerProblem(d.status) ?? "", /`docker info` failed/);
    assert.deepEqual(d.asked, ["info"]);
  }
});

void test("Docker without buildx can't build: the build's flags are buildx's", () => {
  const d = docker({ buildx: 1 });
  assert.match(dockerProblem(d.status) ?? "", /no buildx/);
});
