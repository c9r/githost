// A beacon whose purge always succeeds: for tests that don't watch it (repo-domain.test.ts does).
import type * as BeaconPort from "../../src/repo/beacon-port.ts";

export const NO_BEACON: BeaconPort.Port = { purge: async () => true };
