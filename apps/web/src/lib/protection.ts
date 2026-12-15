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

/** How a change lands on the branch: by a push too, or only by a pull request with this many approvals. */
export type Lands = "push" | number;

/** The most approvals a rule asks for, as GitHub's. */
const MAX_APPROVALS = 6;

export const LANDS: { key: string; label: string }[] = [
  { key: "push", label: "A push or a pull request" },
  { key: "0", label: "A pull request, no approval needed" },
  ...Array.from({ length: MAX_APPROVALS }, (_, i) => ({
    key: String(i + 1),
    label: `A pull request with ${String(i + 1)} ${i === 0 ? "approval" : "approvals"}`,
  })),
];

/** The form's choice, or null when it isn't one of LANDS. */
export const landsOf = (key: string): Lands | null =>
  !LANDS.some((l) => l.key === key) ? null : key === "push" ? key : Number(key);

/** The edit page of one pattern's rule. */
export const rulePath = (name: string, pattern: string) =>
  `${repoSettingsPath(name, "branches")}/${pattern.split("/").map(encodeURIComponent).join("/")}`;

export const SOURCES: { key: Source; label: string }[] = [
  { key: "runner", label: "githost runs it" },
  { key: "any", label: "anyone with write can report it" },
];
