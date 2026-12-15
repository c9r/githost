// A streamed fetch (EngineService's concat, piped by RepoService, framed by git) is one invocation
// of each Worker it passes, and the runtime cuts an invocation off at its CPU limit: past it, git
// reads a pack that stops ("early EOF"). Its CPU grows with the bytes it carries, so what bounds it
// is the work per byte and the most bytes it may carry. This counts that work rather than timing it
// (a timer here measures this machine's load): the byte cap times the measured cost and margin
// fits the CPU limit each of those Workers' config sets. The concat's bytes, header to trailer, are
// checked end to end in engine-domain.test.ts, where git accepts the pack.
import { describe, it } from "node:test";
import { ok } from "node:assert/strict";
import {
  MAX_STREAM_BYTES,
  STREAM_CPU_MARGIN,
  STREAM_CPU_MS_PER_GIB,
} from "../src/engine.ts";
import { resources as engine } from "../resources.ts";
import { resources as repo } from "../../repo/resources.ts";
import { resources as git } from "../../git/resources.ts";

const GiB = 2 ** 30;

void describe("a streamed fetch's CPU", () => {
  void it("carries no more than fits each stream Worker's CPU limit, with a wide margin", () => {
    const worst =
      (MAX_STREAM_BYTES / GiB) * STREAM_CPU_MS_PER_GIB * STREAM_CPU_MARGIN;
    for (const [name, of] of [
      ["engine", engine],
      ["repo", repo],
      ["git", git],
    ] as const)
      for (const mode of ["local", "production"] as const) {
        const cpuMs = of(mode).cpuMs;
        ok(
          cpuMs !== undefined && worst <= cpuMs,
          `${name} (${mode}): a stream's worst CPU, ${String(worst)} ms, past its limit, ${String(cpuMs)} ms`,
        );
      }
    // Not by chance: the default limit, 30 s, wouldn't carry it.
    ok(worst > 30_000);
  });
});
