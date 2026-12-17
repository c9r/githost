// The engine's instance classes (engine-size.ts picks one by the repository's size). Apart from
// engine-size.ts, which needs the Workers runtime's types, so that Node's unit tests can check the
// classes against what a build holds (test/reader-admission.test.ts).

import { READER_MEMORY } from "./reader-admission.ts";

export type EngineClass = {
  /** The Container instance type. */
  instance: "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
  /** The most objects it holds; null for the largest, which holds any. */
  maxObjects: number | null;
  /** The most pack bytes its disk holds with room for a merge and pushes; null for the largest. */
  maxBytes: number | null;
  /** Its memory in bytes. */
  memory: number;
};

/**
 * The classes, smallest first. Object limits from the measured push memory (100 MiB + 200 B an
 * object), at about 55% of memory: basic (1 GiB) 2M, standard-1 (4 GiB) 12M, standard-2 (6 GiB)
 * 18M, standard-3 (8 GiB) 24M. Byte limits from the disk (4, 8, 12, 16 and 20 GB): P bytes of
 * packs need P + M + a reserve at once, where M is a merge's output (at most P, and at most
 * R_max, 4 GiB, packstore.ts), and the reserve holds the pack indexes and pushes staged
 * (`reserveFor`). Clones and archives the engine serves add nothing, however many run at once:
 * each streams to R2 in parts as it is written (the engine's `Upload`). Their cost is memory: one
 * 16 MiB part each (UPLOAD_PART), beside the objects the clone counts, which dominates on a large
 * repository (every fetch and clone measured stayed under 400 MiB at 982k objects, engine-ceiling.md);
 * so on basic (1 GiB) ten small clones at once hold about 160 MiB of parts. So 2P + reserve while P is under R_max, else P + R_max + reserve, with margin for the
 * code caches: basic 1.6 GB, standard-1 3.5 GB, standard-2 6.5 GB, standard-3 10 GB.
 * standard-4 (20 GB) holds any; past about 15 GB of packs its disk can run out
 * (projects/platform/issues/engine-partial-cache.md).
 */
export const ENGINE_CLASSES: readonly EngineClass[] = [
  {
    instance: "basic",
    maxObjects: 2_000_000,
    maxBytes: 1_600_000_000,
    memory: 2 ** 30,
  },
  {
    instance: "standard-1",
    maxObjects: 12_000_000,
    maxBytes: 3_500_000_000,
    memory: 4 * 2 ** 30,
  },
  {
    instance: "standard-2",
    maxObjects: 18_000_000,
    maxBytes: 6_500_000_000,
    memory: 6 * 2 ** 30,
  },
  {
    instance: "standard-3",
    maxObjects: 24_000_000,
    maxBytes: 10_000_000_000,
    memory: 8 * 2 ** 30,
  },
  {
    instance: "standard-4",
    maxObjects: null,
    maxBytes: null,
    // A reader's, which is always this class (engine-reader.ts).
    memory: READER_MEMORY,
  },
];
