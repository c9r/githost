// Cross-references that find no repository: for tests that don't watch them (issues-xref.test.ts does).
import type * as CrossRefsPort from "../../src/repo/cross-refs-port.ts";
import type * as ProjectFactsPort from "../../src/repo/project-facts-port.ts";

export const NO_CROSS_REFS: CrossRefsPort.Port = {
  repoIds: async () => new Map(),
  tell: async () => "gone",
  dropSubLink: async () => "gone",
  depLink: async () => "gone",
};

/** Projects that hold no item: for tests that don't watch them (project-items.test.ts does). */
export const NO_PROJECTS: ProjectFactsPort.Port = {
  tell: async () => "gone",
  offer: async () => "gone",
};
