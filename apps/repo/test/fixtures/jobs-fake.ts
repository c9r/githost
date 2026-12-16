// The jobs' containers (repo/jobs-port.ts) for tests that start none.
import type * as Jobs from "../../src/repo/jobs-port.ts";

const NO_JOBS: Jobs.Port = {
  start: () =>
    Promise.resolve({ kind: "retry", error: "jobs: none in this test" }),
  cancel: () => Promise.resolve(),
  stop: () => Promise.resolve(),
};

export { NO_JOBS };
