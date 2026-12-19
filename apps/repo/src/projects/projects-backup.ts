// A Project's export as its callers see it (projects-export.ts makes it): a type of its own, so the
// clients other Workers import name it without importing the object's code.
import type { Snapshot } from "../export/export.ts";

/** A Project's export: its tables, and which Project it is. */
interface ProjectManifest extends Snapshot {
  readonly project: {
    readonly id: number;
    readonly owner: string;
    readonly number: number;
    readonly title: string;
    readonly created_at: number;
  };
}

export type { ProjectManifest as Manifest };
