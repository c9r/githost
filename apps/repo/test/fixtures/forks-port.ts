// The forks port's fakes (forks-port.ts): one that refuses every call, for a suite whose
// repositories are in no network, and an in-memory network a forks test drives.
import type * as ForksPort from "../../src/forks/forks-port.ts";

/** A port for repositories in no fork network: any call is a test's mistake. */
const unusedForks: ForksPort.Port = {
  refsPage: () => Promise.reject(new Error("no fork network in this test")),
  lend: () => Promise.reject(new Error("no fork network in this test")),
  upstream: () => Promise.reject(new Error("no fork network in this test")),
  readers: () => Promise.reject(new Error("no fork network in this test")),
  synchronized: () => Promise.reject(new Error("no fork network in this test")),
  headGone: () => Promise.reject(new Error("no fork network in this test")),
  borrow: () => Promise.reject(new Error("no fork network in this test")),
  release: () => Promise.reject(new Error("no fork network in this test")),
};

export { unusedForks };
