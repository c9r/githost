// The storage epoch: what shape of storage this release's code needs, in one place. The gateway
// (src/env.ts) and `pnpm selfhost`'s refusal (scripts/selfhost/epoch.ts, and dogfood through it)
// both read it, so a release that changes it changes both. Migration 0012 writes 'd1' into
// instance_meta only when the directory is empty, so a marker is never put on data that wasn't
// made in that epoch. No imports: Node scripts load this file as it is.

/** Each epoch in order, with what it changed (an instance made before it moves; it can't upgrade in place). */
export const EPOCHS = {
  // Landing 2 (program projects/platform/notebooks/registry-design.md): the directory leaves the
  // Registry Durable Object for D1.
  d1: "keeps its directory (accounts, repositories, sign-in) in D1, not in the Registry Durable Object",
  // plat-retire's piece 5 adds the next epoch here, bumps CURRENT_EPOCH, and has its migration
  // write it the same way (only into an empty directory).
} as const;

export type Epoch = keyof typeof EPOCHS;

/** The epoch this release's code needs. */
export const CURRENT_EPOCH: Epoch = "d1";
