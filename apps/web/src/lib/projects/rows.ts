// What the Projects layouts say about a Grid's rows (cards and table rows alike): where an item
// links, its state as an icon and words, its repository when the Project spans several, and the
// headings' iteration dates.

import type {
  FieldVal,
  Grid,
  GridRow,
  OptionColor,
} from "@githost/repo/projects";
import type { IconName } from "../../components/icons";
import { issuePath, pullPath } from "../format";

/** An item's page; undefined for a draft, which lives in the Project alone. */
export function rowHref(r: GridRow): string | undefined {
  if (r.repo === null || r.number === null || r.type === "DraftIssue")
    return undefined;
  const repo = r.repo.owner + "/" + r.repo.name;
  return r.type === "PullRequest"
    ? pullPath(repo, r.number)
    : issuePath(repo, r.number);
}

/** How a state reads: its icon, its words (the icon's accessible name), and its tone. */
export interface RowState {
  readonly icon: IconName;
  readonly label: string;
  readonly tone: "open" | "closed" | "merged" | "draft" | "muted";
}

/** What a state is read from: a Grid's row, or an item as the archive lists it. */
export type StateOf = Pick<
  GridRow,
  "type" | "state" | "stateReason" | "merged" | "draft"
>;

export function rowState(r: StateOf): RowState {
  if (r.type === "Redacted")
    return { icon: "lock", label: "Redacted item", tone: "muted" };
  if (r.type === "DraftIssue")
    return { icon: "issue-draft", label: "Draft issue", tone: "draft" };
  if (r.type === "PullRequest") {
    if (r.merged)
      return {
        icon: "git-merge",
        label: "Merged pull request",
        tone: "merged",
      };
    if (r.state === "closed")
      return {
        icon: "git-pull-request-closed",
        label: "Closed pull request",
        tone: "closed",
      };
    if (r.draft)
      return {
        icon: "git-pull-request-draft",
        label: "Draft pull request",
        tone: "draft",
      };
    return {
      icon: "git-pull-request",
      label: "Open pull request",
      tone: "open",
    };
  }
  if (r.state === "closed")
    return r.stateReason === "not_planned"
      ? { icon: "skip", label: "Closed issue, not planned", tone: "muted" }
      : { icon: "issue-closed", label: "Closed issue", tone: "merged" };
  return { icon: "issue-opened", label: "Open issue", tone: "open" };
}

/** Whether the Grid's rows come from more than one repository: then each names its own. */
export function spansRepos(grid: Grid): boolean {
  const repos = new Set<string>();
  for (const g of grid.groups)
    for (const c of g.cells)
      for (const r of c.rows)
        if (r.repo !== null) repos.add(r.repo.owner + "/" + r.repo.name);
  return repos.size > 1;
}

/** `#n`, or `owner/repo #n` where the Project spans repositories; "" for a draft. */
export function rowRef(r: GridRow, spans: boolean): string {
  if (r.number === null) return "";
  const n = "#" + String(r.number);
  return spans && r.repo !== null
    ? r.repo.owner + "/" + r.repo.name + " " + n
    : n;
}

/** The Grid's fields by id. */
export const fieldsById = (
  fields: readonly FieldVal[],
): ReadonlyMap<number, FieldVal> => new Map(fields.map((f) => [f.fieldId, f]));

const DAY = 86_400_000;
const short = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** A `YYYY-MM-DD` date in words, "Dec 3"; the text itself when it isn't one. */
export function dayWords(date: string): string {
  const t = Date.parse(date + "T00:00:00Z");
  return Number.isNaN(t) ? date : short.format(t);
}

/** An iteration's dates, "Dec 1 – Dec 14": its start, and the last of its `duration` days. */
export function iterationWords(startDate: string, duration: number): string {
  const t = Date.parse(startDate + "T00:00:00Z");
  if (Number.isNaN(t)) return startDate;
  return (
    short.format(t) +
    " – " +
    short.format(t + (Math.max(duration, 1) - 1) * DAY)
  );
}

/** An option's color as the dot's class. */
export const colorClass = (c: OptionColor): string => "pj-c-" + c.toLowerCase();
