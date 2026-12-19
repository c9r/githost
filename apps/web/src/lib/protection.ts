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

/** How a change gets onto the branch: by a push too, or only by a pull request with this many approvals. */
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

/** How the queue lands a group on the branch, as GitHub's merge_method. */
export const QUEUE_METHODS: { key: QueueMethod; label: string }[] = [
  { key: "MERGE", label: "Merge commit" },
  { key: "SQUASH", label: "Squash and merge" },
  { key: "REBASE", label: "Rebase and merge" },
];
export type QueueMethod = "MERGE" | "SQUASH" | "REBASE";

/** A merge queue's settings as the form has them: GitHub's merge_queue parameters but grouping, always ALLGREEN here. */
export interface QueueForm {
  method: QueueMethod;
  /** check_response_timeout_minutes. */
  timeout: number;
  /** max_entries_to_build. */
  maxBuild: number;
  /** max_entries_to_merge. */
  maxMerge: number;
  /** min_entries_to_merge. */
  minMerge: number;
  /** min_entries_to_merge_wait_minutes. */
  minWait: number;
}

/** What a queue starts as when it's turned on: GitHub's own defaults. */
export const QUEUE_DEFAULTS: QueueForm = {
  method: "MERGE",
  timeout: 60,
  maxBuild: 5,
  maxMerge: 5,
  minMerge: 1,
  minWait: 5,
};

/** Each number the form asks for: its field, label, and the range Repo takes (protection-http's parseQueue). */
export const QUEUE_FIELDS: {
  key: Exclude<keyof QueueForm, "method">;
  label: string;
  min: number;
  max: number;
}[] = [
  {
    key: "maxBuild",
    label: "Most pull requests tested at once",
    min: 1,
    max: 100,
  },
  { key: "minMerge", label: "Fewest merged together", min: 1, max: 100 },
  { key: "minWait", label: "Minutes to wait for that many", min: 0, max: 360 },
  { key: "maxMerge", label: "Most merged together", min: 1, max: 100 },
  {
    key: "timeout",
    label: "Minutes a required check may take",
    min: 1,
    max: 360,
  },
];

/** The form's queue settings, or what's wrong with the first field that isn't one of its choices or a whole number in its range. */
export function queueOf(form: FormData): QueueForm | string {
  /** A field's text; a file where text belongs is none. */
  const text = (name: string): string => {
    const v = form.get(name);
    return typeof v === "string" ? v : "";
  };
  const method = text("q-method");
  if (!QUEUE_METHODS.some((m) => m.key === method))
    return "Choose how the queue lands a group.";
  const out: QueueForm = { ...QUEUE_DEFAULTS, method: method as QueueMethod };
  for (const f of QUEUE_FIELDS) {
    const raw = text(`q-${f.key}`).trim();
    const n = Number(raw);
    if (raw === "" || !Number.isInteger(n) || n < f.min || n > f.max)
      return `${f.label}: a whole number from ${String(f.min)} to ${String(f.max)}.`;
    out[f.key] = n;
  }
  return out;
}
