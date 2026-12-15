// A Runner port for tests that don't send dispatches: nothing takes them, so they stay pending.
import type * as Runner from "../../src/repo/runner-port.ts";

const NO_RUNNER: Runner.Port = {
  dispatch: () =>
    Promise.resolve({ kind: "retry", error: "runner: none in this test" }),
};

export { NO_RUNNER };
