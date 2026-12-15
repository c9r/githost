// The parity rows for engine, rev-engine's: main's checks and the system's (tests/parity/parity.ts says how
// a row reads and when the area is complete).
import type { Area } from "./parity.ts";

export const area: Area = {
  id: "engine",
  reviewer: "rev-engine",
  covers:
    "the engine, packs, storage, and the administrators' repository routes",
  inventoried: false,
  rows: [],
};
