// The parity rows for git, rev-git's: main's checks and the system's (tests/parity/parity.ts says how
// a row reads and when the area is complete).
import type { Area } from "./parity.ts";

export const area: Area = {
  id: "git",
  reviewer: "rev-git",
  covers:
    "git and HTTP fetch and push, imports, forks, releases, CI jobs and checks, limits and sheds, and rest's repository routes",
  inventoried: false,
  rows: [],
};
