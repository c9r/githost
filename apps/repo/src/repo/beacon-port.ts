// The beacon's purge as RepoDomain calls it (beacon.ts; program notebooks/edge-cache.md): the
// Worker's own Beacon entrypoint over ctx.exports, or a test's fake.

/** How long a tier keeps "public": the backstop when a purge is refused (edge-cache.md). */
const BEACON_MAX_AGE_S = 60;

/** Purges every cached "public" answer about a repository. False: refused, to retry. */
interface BeaconPort {
  purge(repoId: number): Promise<boolean>;
}

export type { BeaconPort as Port };
export { BEACON_MAX_AGE_S };
