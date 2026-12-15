// Branch protection in the settings (pages/[owner]/[repo]/settings/branches/[...pattern].astro):
// a rule's required checks as the page shows them, each with who may answer it, and where a rule's
// page is. lib/repo/protection.ts reads and writes the rules on the Repo object.
import { repoSettingsPath } from "./format";

export type Source = "runner" | "any";
export interface RequiredRow {
  context: string;
  source: Source;
}

/** A check a workflow job makes starts as "githost runs it"; anything else as "anyone with write". */
export const defaultSource = (context: string, jobs: string[]): Source =>
  jobs.includes(context) ? "runner" : "any";

/** The edit page of one pattern's rule. */
export const rulePath = (name: string, pattern: string) =>
  `${repoSettingsPath(name, "branches")}/${pattern.split("/").map(encodeURIComponent).join("/")}`;

export const SOURCES: { key: Source; label: string }[] = [
  { key: "runner", label: "githost runs it" },
  { key: "any", label: "anyone with write can report it" },
];
