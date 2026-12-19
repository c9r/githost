// The Project Domain's contract (program projects/design/idb-projects/PROJECTS-V2.md): GitHub's Projects
// (v2), one object per Project, `p<id>`. A Project is owned by a person or an organization, holds its
// fields (Title and Status built in; text, number, date, single select and iteration), and its items:
// issues and pull requests from any repository its owner's people can read, and drafts. Each item keeps
// a copy of its content's facts, so a page of a Project is one call, whatever the repositories.
//
// Values cross the object's edge as JSON, so absence there is GitHub's `null`.
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Issues from "../issues/issues.ts";

/** The object's name for Project `id`. */
const projectName = (id: number): string => "p" + String(id);

/** A Project's roles, GitHub's: what its people may do. */
type ProjectRole = "read" | "write" | "admin";

/** What a role may do, ranked: none below read. */
const ROLE_RANK: Readonly<Record<ProjectRole | "none", number>> = {
  none: 0,
  read: 1,
  write: 2,
  admin: 3,
};

/** A caller's permission on a repository, as its Repo's GET / answers it (Repo.View's). */
type RepoPermission = "read" | "triage" | "write" | "maintain" | "admin";

const REPO_RANK: Readonly<Record<RepoPermission, number>> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

/**
 * Who the caller is to a Project's owner. "reader": an org's agent, or a person's fine-grained token,
 * that reads its Projects only, where the base role lets members read. "owner-reader": an owner on a
 * token that reads Projects only: every one, whatever its base role.
 */
type ProjectStanding =
  | "owner"
  | "owner-reader"
  | "member"
  | "reader"
  | "outside";

/** The owner's Tenant's answer (POST /projects/standing): the standing, and which of the repositories asked the caller reads. */
interface StandingAnswer {
  readonly standing: ProjectStanding;
  readonly readable: readonly number[];
  /**
   * The highest Project role an agent's grant and token let a collaborator's role give it, by their
   * organization_projects ("none" without it); null for anyone else, and for an agent neither bounds.
   */
  readonly cap: "read" | "write" | "none" | null;
}

/** The most repositories one standing call asks about. */
const MAX_STANDING_REPOS = 1000;

/** An account as a Project shows it: a creator, an assignee. */
interface ProjectPerson {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Organization" | "Bot";
}

/** A collaborator: a person or an agent given a role on the Project itself (updateProjectV2Collaborators). */
interface Collaborator {
  readonly person: ProjectPerson;
  readonly role: ProjectRole;
}

/** One collaborator's change: a role given, or "none" taking it away (GitHub's NONE). */
interface CollaboratorSet {
  readonly person: ProjectPerson;
  readonly role: ProjectRole | "none";
}

/** A Project's collaborators, at most. */
const MAX_COLLABORATORS = 100;

/** GitHub's ProjectV2FieldType: the kinds of field a Project has. */
type FieldType =
  | "TITLE"
  | "ASSIGNEES"
  | "LABELS"
  | "LINKED_PULL_REQUESTS"
  | "MILESTONE"
  | "REPOSITORY"
  | "REVIEWERS"
  | "PARENT_ISSUE"
  | "SUB_ISSUES_PROGRESS"
  | "ISSUE_TYPE"
  | "TEXT"
  | "NUMBER"
  | "DATE"
  | "SINGLE_SELECT"
  | "ITERATION";

/** The kinds a person can add (GitHub's ProjectV2CustomFieldType, less multi-select, which GitHub's REST lacks). */
type CustomFieldType =
  | "TEXT"
  | "NUMBER"
  | "DATE"
  | "SINGLE_SELECT"
  | "ITERATION";

const CUSTOM_TYPES: readonly CustomFieldType[] = [
  "TEXT",
  "NUMBER",
  "DATE",
  "SINGLE_SELECT",
  "ITERATION",
];

/** GitHub's ProjectV2SingleSelectFieldOptionColor. */
type OptionColor =
  | "BLUE"
  | "GRAY"
  | "GREEN"
  | "ORANGE"
  | "PINK"
  | "PURPLE"
  | "RED"
  | "YELLOW";

const COLORS: readonly OptionColor[] = [
  "BLUE",
  "GRAY",
  "GREEN",
  "ORANGE",
  "PINK",
  "PURPLE",
  "RED",
  "YELLOW",
];

/** A single select's option: its id is a string, GitHub's, stable through renames. */
interface FieldOption {
  readonly id: string;
  readonly name: string;
  readonly color: OptionColor;
  readonly description: string;
}

/** One iteration of an iteration field: `startDate` is `YYYY-MM-DD`, `duration` in days. */
interface FieldIteration {
  readonly id: string;
  readonly title: string;
  readonly startDate: string;
  readonly duration: number;
}

/** An iteration field's settings: weekday its iterations start (1 Monday … 7 Sunday), and their length. */
interface IterationConfig {
  readonly startDay: number;
  readonly duration: number;
  readonly iterations: readonly FieldIteration[];
}

interface FieldVal {
  readonly fieldId: number;
  readonly name: string;
  readonly dataType: FieldType;
  /** Its place in the field list, from 1. */
  readonly position: number;
  /** A single select's options, in order; [] for any other kind. */
  readonly options: readonly FieldOption[];
  /** An iteration field's settings; null for any other kind. */
  readonly iteration: IterationConfig | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A new field (POST /fields), GitHub's: a single select needs an option; an iteration its settings. */
interface FieldCreate {
  readonly name: string;
  readonly dataType: CustomFieldType;
  readonly options: readonly OptionSave[];
  readonly iteration: IterationSave | null;
}

/** An option as a write gives it: with the id of one it keeps, or none for a new one. */
interface OptionSave {
  readonly id: string | null;
  readonly name: string;
  readonly color: OptionColor;
  readonly description: string;
}

/** An iteration field's settings as a write gives them: `startDate` the first iteration's. */
interface IterationSave {
  readonly startDate: string;
  readonly duration: number;
  readonly iterations: readonly {
    readonly id: string | null;
    readonly title: string;
    readonly startDate: string;
    readonly duration: number;
  }[];
}

/** PATCH /fields/:id/option: one option, named by its id; the field's others stay as they are. */
type OptionPatch = FieldOption;

/** A field changed (PATCH /fields/:id): its name, and a single select's options or an iteration's settings, replaced. */
interface FieldPatch {
  readonly name: string | null;
  readonly options: readonly OptionSave[] | null;
  readonly iteration: IterationSave | null;
  /**
   * The field's updatedAt as the writer read it: 409 when it has changed since, so options written
   * back whole can't drop one someone else just added. Null: not asked.
   */
  readonly expectUpdatedAt: number | null;
}

/**
 * An issue's or pull request's facts, copied into each item it is (ISSUES-DB.md): what a Project sorts,
 * filters and draws. Never its text, which a copy would go on showing after someone took it out of
 * the issue: GET /items/texts reads it from the issue, for whoever asks.
 */
interface ContentFacts {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly isPull: boolean;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly stateReason: string | null;
  readonly merged: boolean;
  readonly type: string | null;
  readonly author: ProjectPerson | null;
  readonly assignees: readonly ProjectPerson[];
  readonly labels: readonly {
    readonly name: string;
    readonly color: string;
    readonly description: string | null;
  }[];
  readonly milestone: {
    readonly number: number;
    readonly title: string;
    readonly description: string | null;
    readonly dueOn: number | null;
    readonly state: "open" | "closed";
  } | null;
  readonly parent: number | null;
  /** The parent's title as its Repo last told it (stale until this issue's next change); absent before 4b. */
  readonly parentTitle?: string | null | undefined;
  /** A draft pull request; absent before 4b, and false for an issue. */
  readonly draft?: boolean | undefined;
  /** Blocked by an open issue (GitHub's Blocked icon); absent: not blocked. */
  readonly blocked?: boolean | undefined;
  /** An issue's linked pull requests (LinkedPull), newest first; absent until its Repo next tells it. */
  readonly linkedPulls?: readonly LinkedPull[] | undefined;
  /** A pull request's reviewers (Reviewer); absent until its Repo next tells it. */
  readonly reviewers?: readonly Reviewer[] | undefined;
  readonly subIssues: { readonly total: number; readonly completed: number };
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
}

/** An issue's or pull request's facts, or undefined for a draft or a redacted item. */
function contentFacts(c: ItemContent): ContentFacts | undefined {
  return c.type === "Issue" || c.type === "PullRequest" ? c.facts : undefined;
}

/** A draft's own content: it lives in the Project alone. */
interface DraftFacts {
  readonly title: string;
  readonly body: string;
  readonly assignees: readonly ProjectPerson[];
}

/** What a Project stores of an item. */
type StoredContent =
  | { readonly type: "Issue" | "PullRequest"; readonly facts: ContentFacts }
  | { readonly type: "DraftIssue"; readonly draft: DraftFacts };

type ItemContent =
  | StoredContent
  /** An issue or pull request in a repository the caller doesn't read: GitHub's REDACTED item, as it's answered (never stored). */
  | { readonly type: "Redacted" };

/** An item's value for one custom field. */
type ItemValue =
  | { readonly fieldId: number; readonly kind: "text"; readonly text: string }
  | {
      readonly fieldId: number;
      readonly kind: "number";
      readonly number: number;
    }
  | { readonly fieldId: number; readonly kind: "date"; readonly date: string }
  | {
      readonly fieldId: number;
      readonly kind: "option";
      readonly optionId: string;
    }
  | {
      readonly fieldId: number;
      readonly kind: "iteration";
      readonly iterationId: string;
    };

interface ItemVal {
  readonly itemId: number;
  readonly content: ItemContent;
  readonly creator: ProjectPerson;
  /** Its order among the Project's items (GitHub's POSITION), ascending. */
  readonly position: number;
  readonly archivedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly values: readonly ItemValue[];
}

/** One value set: a field and what it holds now, or null to clear it. */
interface ValueSet {
  readonly fieldId: number;
  readonly value:
    | { readonly text: string }
    | { readonly number: number }
    | { readonly date: string }
    | { readonly optionId: string }
    | { readonly iterationId: string }
    /** REST's value, read by the field's kind: an option's or iteration's id, a date, text or a number. */
    | { readonly raw: string | number }
    | null;
}

/**
 * A value set by names, as people say it: the field's name, and an option's or iteration's name, a
 * date, text or a number (null clears it). The Project resolves it against its fields.
 */
interface NamedSet {
  readonly field: string;
  readonly value: string | number | null;
}

/** PATCH /items/:id: values set, archived or not, and a draft's own title, body and assignees. */
interface ItemPatch {
  readonly values: readonly ValueSet[];
  /** Values by names (mcp's project_set_item): one write, no read of the fields first. */
  readonly named: readonly NamedSet[];
  readonly archived: boolean | null;
  readonly draft: {
    readonly title: string | null;
    readonly body: string | null;
  } | null;
  /**
   * githost's web alone (a board's drop): a move in the same write as the values, after an item,
   * or `after: null` for the top. GitHub's shapes never send it.
   */
  readonly position: { readonly after: number | null } | null;
  /** githost's web alone: the item's `updatedAt` as the caller last read it; another is a 409. */
  readonly expect: number | null;
}

/** POST /archive: items archived, or brought back, in one write (at most MAX_PAGE). */
interface ArchiveSet {
  readonly items: readonly number[];
  readonly archived: boolean;
}

/** GET /archive: a page of the archived items, the latest archived first, and the words they match. */
interface ArchiveQuery {
  /** Words a title holds, every one of them, in any case; empty for all. */
  readonly words: readonly string[];
  readonly first: number;
  readonly after: string | undefined;
}

/** PUT /items/:id/position. */
interface ItemMove {
  /** The item it goes after; null for the top. */
  readonly after: number | null;
  /** As ItemPatch's. */
  readonly expect: number | null;
}

/**
 * What a write changed, as it was before: each field it set, as a ValueSet that puts it back, and
 * the item it came after (null at the top), so the web can offer Undo without a read.
 */
interface ItemBefore {
  readonly values: readonly ValueSet[];
  readonly after: number | null;
}

/** POST /items: an issue or pull request, by its repository and number, as the front resolved them. */
interface ItemAdd {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/**
 * PUT /items/facts: an item's issue or pull request as its Repo tells it changed (project-items-ops.ts),
 * on repo's own claim S(repo, project-facts).
 */
interface FactsTold {
  readonly repoId: number;
  /** The repository's name now: the item keeps its owner's login as it had it. */
  readonly repo: string;
  readonly issue: Issues.Val;
  readonly extras: ContentExtras;
}

/** The most linked pull requests, and the most reviewers, an item keeps. */
const MAX_ITEM_LINKED = 20;
const MAX_ITEM_REVIEWERS = 20;

/**
 * A pull request that named the item's issue, as the issue's own page lists them. Always one of the
 * issue's repository: whoever reads the item reads it, and one in another repository is left out
 * because the item's readers may not read it.
 */
interface LinkedPull {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
}

/** A reviewer's word on a pull request: asked and not yet given, or the latest verdict they gave. */
type ReviewWord = "requested" | "approved" | "changes_requested";

/** Who a pull request asks to review it, or who has approved it or asked for changes. */
interface Reviewer {
  readonly person: ProjectPerson;
  readonly word: ReviewWord;
}

/** What an item keeps of its content beside its issue: its Repo reads them locally as it tells. */
interface ContentExtras {
  /** Its parent's title; null for none. */
  readonly parentTitle: string | null;
  /** A draft pull request. */
  readonly draft: boolean;
  readonly linkedPulls: readonly LinkedPull[];
  /** By account: the Project names them, as it does assignees. */
  readonly reviewers: readonly {
    readonly accountId: number;
    readonly word: ReviewWord;
  }[];
}

/** POST /project-items/:n's answer: the issue as the Repo has it, and its extras. */
interface JoinAnswer {
  readonly issue: Issues.Val;
  readonly extras: ContentExtras;
}

/** POST /items/batch: up to MAX_BATCH_ADD of one repository's issues and pull requests at once. */
interface ItemsAdd {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly numbers: readonly number[];
  /** What each item added takes, as Add item in a view's column or group gives it. */
  readonly values: readonly ValueSet[];
}

/**
 * POST /items/batch's answer: the items added, the numbers already items here, and those that
 * don't exist or the caller can't read, together, so it never says which of those exist.
 */
type FramedItemsAdded = Framed & {
  readonly added: readonly ItemVal[];
  readonly already: readonly number[];
  readonly unreadable: readonly number[];
};

/** The Repo's POST /project-items/batch: each issue with the item it is and the Status it has. */
interface BatchJoin {
  readonly projectId: number;
  readonly items: readonly {
    readonly number: number;
    readonly itemId: number;
    readonly status: ItemStatus;
  }[];
}

/** Its answer: those joined, read as the person reads them; the rest, unread. */
interface BatchJoinAnswer {
  readonly joined: readonly (JoinAnswer & { readonly itemId: number })[];
  readonly unreadable: readonly number[];
}

/** An item's Status option, as its issue's Repo keeps it (project-items); null for none. */
type ItemStatus = { readonly optionId: string; readonly name: string } | null;

/** PUT /items/facts's answer: the item, and its Status after the workflows ran. */
interface FactsAnswer {
  readonly itemId: number;
  readonly status: ItemStatus;
}

/**
 * POST /items/:id/convert (GitHub's convertProjectV2DraftIssueItemToIssue): the repository a draft
 * becomes an issue in, as the front resolved it. The item keeps its id, place and values.
 */
interface ItemConvert {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
}

/** GitHub's built-in workflows that set an item's Status (ProjectV2Workflow), by what sets them off. */
type WorkflowKind =
  | "item_added"
  | "item_reopened"
  | "item_closed"
  | "pull_request_merged";

/**
 * Each workflow as GitHub has it: its number and name, on or off by default, and the Status option
 * it sets by default, by name (a Project without that option sets nothing).
 */
const WORKFLOWS: readonly {
  readonly kind: WorkflowKind;
  readonly number: number;
  readonly name: string;
  readonly enabled: boolean;
  readonly status: string;
}[] = [
  {
    kind: "item_added",
    number: 1,
    name: "Item added to project",
    enabled: false,
    status: "Todo",
  },
  {
    kind: "item_reopened",
    number: 2,
    name: "Item reopened",
    enabled: false,
    status: "In Progress",
  },
  {
    kind: "item_closed",
    number: 3,
    name: "Item closed",
    enabled: true,
    status: "Done",
  },
  {
    kind: "pull_request_merged",
    number: 4,
    name: "Pull request merged",
    enabled: true,
    status: "Done",
  },
];

/** A workflow as a Project runs it now: on or off, and the Status option it sets (null: none here). */
interface WorkflowVal {
  readonly number: number;
  readonly kind: WorkflowKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly optionId: string | null;
  /** When someone last changed it; null for GitHub's default, unchanged. */
  readonly updatedAt: number | null;
}

/** PATCH /workflows/:number: turned on or off, and the Status option it sets; null leaves either as it is. */
interface WorkflowPatch {
  readonly enabled: boolean | null;
  readonly optionId: string | null;
}

/** GitHub's auto-archive: items its filter matches are archived, checked every ARCHIVE_EVERY. */
interface AutoArchiveVal {
  readonly enabled: boolean;
  readonly filter: string;
  readonly updatedAt: number | null;
}

/** PUT /workflows/auto-archive. */
interface AutoArchiveSave {
  readonly enabled: boolean;
  readonly filter: string;
}

/** Auto-archive before anyone sets it: GitHub's filter, off. */
const AUTO_ARCHIVE_DEFAULT: AutoArchiveVal = {
  enabled: false,
  filter: "is:closed updated:<@today-2w",
  updatedAt: null,
};

/** How often auto-archive looks, and the most it archives at a time (the rest at once after). */
const ARCHIVE_EVERY = 6 * 60 * 60 * 1000;
/**
 * How soon after a change auto-archive looks again: an issue closed, or an item set, comes to match
 * its filter then, and goes within a minute rather than at the next ARCHIVE_EVERY. Changes close
 * together share the one look.
 */
const ARCHIVE_SOON = 60 * 1000;
const MAX_ARCHIVE_PASS = 500;

/**
 * GitHub's auto-add: a repository's issues and pull requests its filter matches are added as they
 * open or change (an empty filter takes them all). What's there already isn't added.
 */
interface AutoAddVal {
  readonly number: number;
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly filter: string;
  readonly enabled: boolean;
  /** Who last set it: the creator of what it adds. */
  readonly by: ProjectPerson;
  readonly updatedAt: number;
}

/** POST /workflows/auto-add: the repository as the front resolved it. */
interface AutoAddSave {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly filter: string;
  readonly enabled: boolean;
}

/** PATCH /workflows/auto-add/:n; null leaves either as it is. */
interface AutoAddPatch {
  readonly filter: string | null;
  readonly enabled: boolean | null;
}

/** The most auto-adds a Project keeps (GitHub's Enterprise limit). */
const MAX_AUTO_ADDS = 20;

/** PUT /items/offer's answer: the item added (or already here), or null where no filter takes it. */
interface OfferAnswer {
  readonly itemId: number | null;
  readonly status: ItemStatus;
}

/** GET /workflows: every workflow in order, with the Project, its fields and the caller's role. */
type FramedWorkflows = Framed & {
  readonly role: ProjectRole;
  readonly workflows: readonly WorkflowVal[];
  readonly autoArchive: AutoArchiveVal;
  /**
   * Auto-archive stands paused: the Project has more than MAX_COPIED_ITEMS open items, which it
   * can't yet match a filter against. Null when it runs.
   */
  readonly autoArchivePaused: string | null;
  /** Only those whose repository the caller reads. */
  readonly autoAdds: readonly AutoAddVal[];
};

/** GitHub's Insights chart layouts (current charts). */
type ChartLayout = "bar" | "column" | "stacked_bar" | "stacked_column" | "line";

const CHART_LAYOUTS: readonly ChartLayout[] = [
  "column",
  "bar",
  "stacked_column",
  "stacked_bar",
  "line",
];

/** A chart: a field across X, optionally one it's grouped by, items counted or a number field summed. */
interface ChartVal {
  /** Its number in the Project, from 1; 0 for the chart a Project shows before any is saved. */
  readonly number: number;
  readonly name: string;
  readonly layout: ChartLayout;
  readonly xField: number;
  readonly groupField: number | null;
  /** The number field summed; null counts items. */
  readonly sumField: number | null;
  readonly filter: string | null;
}

/** POST /charts, PATCH /charts/:n: a chart as saved. */
type ChartSave = Omit<ChartVal, "number">;

/** GET /insights: one chart's read, the saved one (`chart`) or the query's unsaved changes. */
interface InsightsQuery {
  readonly chart: number | null;
  readonly layout: ChartLayout | null;
  readonly xField: number | null;
  /** `{field: null}` drops the grouping; null leaves the chart's. */
  readonly groupField: { readonly field: number | null } | null;
  readonly sumField: { readonly field: number | null } | null;
  /** Empty drops the filter; null leaves the chart's. */
  readonly filter: string | null;
}

/** The most charts a Project keeps, and the most X values or groups a chart draws (the rest are "and more"). */
const MAX_CHARTS = 20;
const MAX_CHART_KEYS = 50;

/** A chart's read: its X values and groups in order, each cell's count or sum, and the charts' list. */
type Insights = Framed & {
  readonly role: ProjectRole;
  readonly charts: readonly ChartVal[];
  /** The chart as drawn, the query's changes applied. */
  readonly chart: ChartVal;
  readonly x: readonly Heading[];
  /** One heading for an ungrouped chart: everything. */
  readonly groups: readonly Heading[];
  /** values[x][group]. */
  readonly values: readonly (readonly number[])[];
  /** X values or groups past MAX_CHART_KEYS, left out. */
  readonly more: { readonly x: number; readonly groups: number };
  readonly total: number;
  /** Items in repositories the caller doesn't read: in no count, and said beside the chart. */
  readonly unread: number;
  readonly filterErrors: readonly FilterError[];
};

/**
 * An item's state as GitHub's burn-up counts it, never its Status: open (a draft is), completed
 * (an issue closed as completed, or a pull request merged), not planned (closed as not planned, or as
 * a duplicate), or closed (a pull request closed unmerged).
 */
type ItemState = "open" | "completed" | "not_planned" | "closed";

const ITEM_STATES: readonly ItemState[] = [
  "open",
  "completed",
  "not_planned",
  "closed",
];

/** An item's state from what it holds. */
function itemStateOf(c: StoredContent): ItemState {
  if (c.type === "DraftIssue" || c.facts.state === "open") return "open";
  if (c.facts.isPull) return c.facts.merged ? "completed" : "closed";
  return c.facts.stateReason === "not_planned" ||
    c.facts.stateReason === "duplicate"
    ? "not_planned"
    : "completed";
}

/** The burn-up's time ranges (GitHub's 2 weeks, 1 month, 3 months, and everything). */
const BURNUP_RANGES = ["2w", "1m", "3m", "max"] as const;
type BurnupRange = (typeof BURNUP_RANGES)[number];

/** GET /insights/burnup. */
interface BurnupQuery {
  readonly range: BurnupRange;
  /** A view's filter; null: none. */
  readonly filter: string | null;
}

/** The items in each state at the end of one day (or week): those added by then, not since archived or deleted. */
interface BurnupPoint {
  readonly at: number;
  readonly open: number;
  readonly completed: number;
  readonly notPlanned: number;
  readonly closed: number;
}

/**
 * The most state changes one burn-up reads, newest first. Past it, the chart starts at the oldest
 * change read (`cut`), since before it a state would be a guess.
 */
const MAX_STATE_ROWS = 5_000;

/** A range past this many days draws a point a week, not a day. */
const BURNUP_DAILY_DAYS = 120;

type Burnup = Framed & {
  readonly role: ProjectRole;
  readonly range: BurnupRange;
  /** The saved charts, for the list beside it. */
  readonly charts: readonly ChartVal[];
  /** Its points' spacing. */
  readonly step: "day" | "week";
  /** Oldest first, the last at `to`. */
  readonly points: readonly BurnupPoint[];
  readonly from: number;
  readonly to: number;
  /**
   * When the Project began keeping each change (migration 0017). Before it, an item is open from
   * when it was added and closed from when it closed: a reopen and close then aren't seen. Null:
   * kept from the Project's start.
   */
  readonly historyFrom: number | null;
  /** Past MAX_STATE_ROWS changes, where what was read begins (the chart starts there); else null. */
  readonly cut: number | null;
  /** The filter's items now, the counts' last point. */
  readonly total: number;
  /** Items in repositories the caller doesn't read: in no count, and said beside the chart. */
  readonly unread: number;
  readonly filterErrors: readonly FilterError[];
};

/** POST /drafts. */
interface DraftAdd {
  readonly title: string;
  readonly body: string;
}

interface ProjectVal {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly shortDescription: string | null;
  readonly readme: string | null;
  readonly public: boolean;
  readonly closedAt: number | null;
  readonly creator: ProjectPerson;
  /** What an organization's members may do here (GitHub's base role); a person's Project has none. */
  readonly baseRole: ProjectRole | "none";
  /** The repository folder it's the board of, `<repoId>:<path>`; null for none. */
  readonly folder: string | null;
  /** An organization's template, offered to start new Projects from (markProjectV2AsTemplate). */
  readonly template: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** POST /: the Project as its owner's Tenant made it. */
interface ProjectCreate {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly creator: ProjectPerson;
  /** What a copy takes from the Project it copies (copyProjectV2); null for a new one. */
  readonly template: ProjectTemplate | null;
}

/** A custom field as a copy takes it: the source's id, so its views and values can name it. */
interface TemplateField {
  readonly fieldId: number;
  readonly name: string;
  readonly dataType: CustomFieldType;
  readonly options: readonly OptionSave[];
  readonly iteration: IterationSave | null;
}

/** A view as a copy takes it, naming the source's field ids. */
interface TemplateView {
  readonly name: string;
  readonly layout: ViewLayout;
  readonly filter: string | null;
  readonly visibleFields: readonly number[];
  readonly sortBy: readonly ViewSort[];
  readonly groupBy: readonly number[];
  readonly verticalGroupBy: readonly number[];
  readonly sliceBy: number | null;
  readonly fieldSums: FieldSums;
  readonly roadmap: RoadmapSettings;
  readonly columns: ColumnSettings;
}

/** A draft as a copy takes it, with its custom fields' values (the source's field ids). */
interface TemplateDraft {
  readonly title: string;
  readonly body: string;
  readonly values: readonly ValueSet[];
}

/**
 * What copyProjectV2 copies, GitHub's: the description and README, Status's options, the custom
 * fields, the views, the workflows, and the drafts when asked (at most MAX_COPIED_DRAFTS). Issues
 * and pull requests stay in the Project they're in; nobody's role is copied.
 */
interface ProjectTemplate {
  readonly shortDescription: string | null;
  readonly readme: string | null;
  readonly status: readonly OptionSave[] | null;
  /** The source's built-in fields by id, so its views can name them: they're matched here by name. */
  readonly builtIn: readonly {
    readonly fieldId: number;
    readonly name: string;
  }[];
  readonly fields: readonly TemplateField[];
  readonly views: readonly TemplateView[];
  readonly workflows: readonly {
    readonly kind: WorkflowKind;
    readonly enabled: boolean;
    readonly optionId: string | null;
  }[];
  /** Null where nobody has set it. Auto-adds aren't copied, as GitHub doesn't copy them. */
  readonly autoArchive: AutoArchiveSave | null;
  readonly drafts: readonly TemplateDraft[];
}

/** The most drafts a copy takes, in their order. */
const MAX_COPIED_DRAFTS = 100;

/** POST /copy (copyProjectV2): the new Project's owner, as the front resolved it, and its title. */
interface ProjectCopy {
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly title: string;
  readonly includeDrafts: boolean;
}

/** PATCH /: what changes, GitHub's updateProjectV2; null leaves it. */
interface ProjectPatch {
  readonly title: string | null;
  readonly shortDescription: string | null;
  readonly readme: string | null;
  /** The README the new one was written over: another there now is a 409. Null doesn't ask. */
  readonly readmeWas: string | null;
  readonly public: boolean | null;
  readonly closed: boolean | null;
  /** markProjectV2AsTemplate / unmarkProjectV2AsTemplate: an organization's Project only. */
  readonly template: boolean | null;
}

/** GET /: the Project and what the caller may do there. */
interface ProjectView {
  readonly project: ProjectVal;
  readonly role: ProjectRole;
  /** Its items not archived (GitHub's items totalCount), and its fields, counted. */
  readonly items: number;
  readonly fields: number;
  /** Its fields, in order (≤ MAX_FIELDS): a front answers a Project's fields from this one call. */
  readonly fieldVals: readonly FieldVal[];
}

/** GitHub's view layouts, as REST names them (GraphQL's TABLE_LAYOUT, BOARD_LAYOUT, ROADMAP_LAYOUT). */
type ViewLayout = "table" | "board" | "roadmap";

const LAYOUTS: readonly ViewLayout[] = ["table", "board", "roadmap"];

type SortDirection = "asc" | "desc";

/** A roadmap's marker line: an iteration field's iterations, the items' milestones, or a date field. */
type RoadmapMarker =
  | { readonly kind: "iteration"; readonly fieldId: number }
  | { readonly kind: "milestone" }
  | { readonly kind: "date"; readonly fieldId: number };

type RoadmapZoom = "month" | "quarter" | "year";

const ZOOMS: readonly RoadmapZoom[] = ["month", "quarter", "year"];

/**
 * A roadmap's settings, githost's own (roadmap-ux): GitHub keeps them but its API shows none. Its
 * start and target date fields (date or iteration; null until chosen), its zoom and its markers.
 */
interface RoadmapSettings {
  readonly startField: number | null;
  readonly targetField: number | null;
  readonly zoom: RoadmapZoom;
  readonly markers: readonly RoadmapMarker[];
}

const ROADMAP_DEFAULT: RoadmapSettings = {
  startField: null,
  targetField: null,
  zoom: "month",
  markers: [],
};

/** A view's field sums (GitHub's View › Field sum, in group heads): number fields, and the count. */
interface FieldSums {
  readonly fields: readonly number[];
  readonly count: boolean;
}

const SUMS_DEFAULT: FieldSums = { fields: [], count: false };

/**
 * A board's columns, githost's own (projects-ux; GitHub's advisory limits): a column's limit by
 * option id, and the columns hidden ("none" for the "No <field>" column).
 */
interface ColumnSettings {
  readonly limits: Readonly<Record<string, number>>;
  readonly hidden: readonly string[];
}

const COLUMNS_DEFAULT: ColumnSettings = { limits: {}, hidden: [] };

/** One sort: a field and its direction, applied in order. */
interface ViewSort {
  readonly fieldId: number;
  readonly direction: SortDirection;
}

/** A Project's view (GitHub's ProjectV2View; REST's view). Field ids are the Project's fields'. */
interface ViewVal {
  readonly viewId: number;
  /** Its number in the Project, from 1, never reused. */
  readonly number: number;
  readonly name: string;
  readonly layout: ViewLayout;
  /** GitHub's filter query, as written; null for none. */
  readonly filter: string | null;
  /** The fields it shows, in order (a roadmap shows none: GitHub's `visible_fields` isn't one's). */
  readonly visibleFields: readonly number[];
  readonly sortBy: readonly ViewSort[];
  /** Its row grouping, at most one field. */
  readonly groupBy: readonly number[];
  /** A board's columns, at most one field. */
  readonly verticalGroupBy: readonly number[];
  /** githost's own, as GitHub keeps them unseen by its API: the field it's sliced by (any layout). */
  readonly sliceBy: number | null;
  readonly fieldSums: FieldSums;
  readonly roadmap: RoadmapSettings;
  readonly columns: ColumnSettings;
  /** Its place among the views, ascending. */
  readonly position: number;
  readonly creator: ProjectPerson;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * POST /views, GitHub's body: `visibleFields` null for the layout's default fields. githost's own
 * settings ride along (null for the default), so a view is made whole in one write: "Save as new
 * view" and Duplicate are one create.
 */
interface ViewCreate {
  readonly name: string;
  readonly layout: ViewLayout;
  readonly filter: string | null;
  readonly visibleFields: readonly number[] | null;
  readonly sortBy: readonly ViewSort[];
  readonly groupBy: readonly number[];
  readonly verticalGroupBy: readonly number[];
  readonly sliceBy: number | null;
  readonly fieldSums: FieldSums | null;
  readonly roadmap: RoadmapSettings | null;
  readonly columns: ColumnSettings | null;
}

/**
 * PATCH /views/:n/column: one column of a board, the others left as they are (two people setting two
 * columns both keep theirs). `limit` null takes its limit away; what's undefined stays.
 */
interface ColumnPatch {
  readonly key: string;
  readonly limit: number | null | undefined;
  readonly hidden: boolean | undefined;
}

/** PATCH /views/:number: what changes; null leaves it. A `filter` of "" clears it. */
interface ViewPatch {
  readonly name: string | null;
  readonly layout: ViewLayout | null;
  readonly filter: string | null;
  readonly visibleFields: readonly number[] | null;
  readonly sortBy: readonly ViewSort[] | null;
  readonly groupBy: readonly number[] | null;
  readonly verticalGroupBy: readonly number[] | null;
  /** `{field: null}` clears it; null leaves it. */
  readonly sliceBy: { readonly field: number | null } | null;
  readonly fieldSums: FieldSums | null;
  readonly roadmap: RoadmapSettings | null;
  readonly columns: ColumnSettings | null;
  /**
   * Its new place among the views: after the view numbered `viewNumber`, or first for null
   * (updateProjectV2ViewPosition, as GitHub's updateProjectV2ItemPosition places an item); null
   * leaves it.
   */
  readonly after: { readonly viewNumber: number | null } | null;
}

/** A view's routes' answer: the view, with the Project and its fields to shape it. */
type FramedView = Framed & { readonly view: ViewVal };
/** GET /views: every view, in order (≤ MAX_VIEWS). */
type FramedViews = Framed & { readonly views: readonly ViewVal[] };

type FramedCollaborators = Framed & {
  readonly collaborators: readonly Collaborator[];
};

/** GET /access: who has a role here, and what the organization's members get (project.baseRole). */
type FramedAccess = FramedCollaborators & { readonly role: ProjectRole };

/** The most views a Project has (GitHub's 50). */
const MAX_VIEWS = 50;
/** The longest view name and filter. */
const MAX_VIEW_NAME = 256;
const MAX_FILTER = 1024;

// ---- the grid: a board's or a table's one read (GET /views/:n/grid) ----

/** A grid's paging: the first answer's groups from `after`, or one cell's next page ("Load more"). */
type GridPage =
  | { readonly groups: { readonly after: string | null } }
  | {
      readonly cell: {
        readonly group: string;
        readonly column: string;
        readonly after: string;
      };
    };

/** The read's query: overrides of the saved view (unsaved changes ride the URL), and paging. */
interface GridQuery {
  /** An unsaved layout (GitHub lets one draw before it's saved); null: the view's. */
  readonly layout: ViewLayout | null;
  /** null: the view's own. */
  readonly filter: string | null;
  readonly sortBy: readonly ViewSort[] | null;
  /** [] turns the view's grouping off. */
  readonly groupBy: readonly number[] | null;
  readonly verticalGroupBy: readonly number[] | null;
  /** 1..MAX_PER_CELL. */
  readonly perCell: number;
  readonly page: GridPage;
  /** The slice value to show (a Slice value's key); null for every item. */
  readonly slice: CellKey | null;
  /** The field to slice by, `{field: null}` for none; null: the view's own. */
  readonly sliceBy: { readonly field: number | null } | null;
  /** null: the view's own. */
  readonly fieldSums: FieldSums | null;
  /** The fields whose values its rows carry: an unsaved choice of them; null: the view's own. */
  readonly visibleFields: readonly number[] | null;
}

/** A group's or column's key: an option or iteration id, a value's, "none" for "No <field>", "all" ungrouped. */
type CellKey = string;

/** What a heading draws: an iteration's dates (and whether it's the current one), an assignee. */
interface Heading {
  readonly key: CellKey;
  readonly name: string;
  readonly color: OptionColor | null;
  readonly description: string | null;
  readonly person: ProjectPerson | null;
  readonly iteration: {
    readonly startDate: string;
    readonly duration: number;
    readonly current: boolean;
  } | null;
}

interface GridColumn extends Heading {
  /** The view's advisory limit (columns.limits); null for none. */
  readonly limit: number | null;
  /** Hidden by the view (columns.hidden): listed and counted, with no cell in any group. */
  readonly hidden: boolean;
  /** Its items across every group. */
  readonly count: number;
  /** Over its items across every group; null when the view sums nothing. */
  readonly sums: Sums | null;
}

/** A view's field sums (field_sums) over some items: the count if asked, each number field's total. */
interface Sums {
  readonly count: number | null;
  /** By field id (wire keys are strings). */
  readonly fields: Readonly<Record<string, number>>;
}

/** GitHub's slice panel: the slice field's values, each with its items under the filter, "No <field>" first. */
interface Slice {
  readonly field: number;
  /** The value this answer shows; null for every item. */
  readonly applied: CellKey | null;
  readonly values: readonly (Heading & { readonly count: number })[];
}

interface GridCell {
  readonly column: CellKey;
  /** Every item in the cell, not the page. */
  readonly count: number;
  readonly rows: readonly GridRow[];
  readonly after: string | null;
  /** The view's field sums over the cell's items (not the page); null when the view sums nothing. */
  readonly sums: Sums | null;
}

interface GridGroup extends Heading {
  readonly count: number;
  /** One per shown column, in column order. */
  readonly cells: readonly GridCell[];
  /** Over the group's items, each once. */
  readonly sums: Sums | null;
}

/** A card's or a row's content: enough to draw it without a second read. */
interface GridRow {
  readonly itemId: number;
  readonly position: number;
  /** "Redacted": an item in a repository the caller doesn't read, titled to say so, with nothing of its content. */
  readonly type: "Issue" | "PullRequest" | "DraftIssue" | "Redacted";
  readonly title: string;
  readonly number: number | null;
  readonly repo: { readonly owner: string; readonly name: string } | null;
  /** null for a draft. */
  readonly state: "open" | "closed" | null;
  readonly stateReason: string | null;
  readonly merged: boolean;
  /** A draft pull request. */
  readonly draft: boolean;
  /** An open issue waiting on another that's open (GitHub's Blocked icon, on a board's cards). */
  readonly blocked: boolean;
  readonly issueType: string | null;
  readonly assignees: readonly ProjectPerson[];
  readonly labels: readonly { readonly name: string; readonly color: string }[];
  /** `title` null until its Repo next tells it (the card says "Part of #n"). */
  readonly parent: {
    readonly number: number;
    readonly title: string | null;
  } | null;
  readonly subIssues: { readonly total: number; readonly completed: number };
  /** An issue's linked pull requests, all in its own repository; empty for anything else. */
  readonly linkedPulls: readonly LinkedPull[];
  /** A pull request's reviewers; empty for anything else. */
  readonly reviewers: readonly Reviewer[];
  /** The facts' updatedAt: when its issue last changed (a draft's own). */
  readonly updatedAt: number;
  /** The item's own updatedAt, for a write's `expect`. */
  readonly itemUpdatedAt: number;
  /** Only the view's visible fields' values. */
  readonly values: readonly ItemValue[];
}

/** A filter's part that didn't apply: the rest still did (GitHub marks it and shows results). */
interface FilterError {
  readonly qualifier: string;
  readonly message: string;
}

/** A view's tab: every view of the Project, in order, comes with a grid. */
interface ViewTab {
  readonly number: number;
  readonly name: string;
  readonly layout: ViewLayout;
}

interface Grid {
  readonly project: ProjectVal;
  /** The caller's role, as GET / answers it: what the page offers (drag, Add item, Save). */
  readonly role: ProjectRole;
  /** The view tabs (≤ MAX_VIEWS), in order. */
  readonly views: readonly ViewTab[];
  /** The view as saved. */
  readonly view: ViewVal;
  /** What this answer used, overrides included. */
  readonly applied: {
    /** An unsaved layout draws as it would saved: a board's columns are its own, else Status. */
    readonly layout: ViewLayout;
    readonly filter: string | null;
    readonly sortBy: readonly ViewSort[];
    readonly groupBy: readonly number[];
    readonly verticalGroupBy: readonly number[];
  };
  readonly filterErrors: readonly FilterError[];
  /** False when a sort applies: the web keeps drags across columns, not reordering. */
  readonly manualOrder: boolean;
  readonly fields: readonly FieldVal[];
  /** [{key: "all"}] for a table. */
  readonly columns: readonly GridColumn[];
  /** [{key: "all"}] ungrouped; "none" first, when an item is in it. */
  readonly groups: readonly GridGroup[];
  readonly groupsAfter: string | null;
  /** Groups before this page. */
  readonly groupsBefore: number;
  /** Groups past this page. */
  readonly groupsMore: number;
  /** The page of groups before this one: its cursor (null: the first page) and how many it holds; null on the first. */
  readonly groupsPrevious: {
    readonly after: string | null;
    readonly count: number;
  } | null;
  /** Items the filter (and the slice) match, each once. */
  readonly total: number;
  /** The view's slice panel; null when it slices by nothing. */
  readonly slice: Slice | null;
}

/** A roadmap bar's end: a date field's date, an iteration field's iteration (its days), or unset. */
type RoadmapEnd =
  | { readonly date: string }
  | { readonly iteration: FieldIteration }
  | null;

/** A roadmap row: a grid row with its bar's ends, the dates its markers name, and its milestone. */
interface RoadmapRow extends GridRow {
  /** The view's start field's value; null unset (or no start field). */
  readonly start: RoadmapEnd;
  readonly target: RoadmapEnd;
  /** Each date marker's field value, by field id (wire keys are strings). */
  readonly dates: Readonly<Record<string, string | null>>;
  /** `dueOn` YYYY-MM-DD. */
  readonly milestone: {
    readonly title: string;
    readonly dueOn: string | null;
  } | null;
}

interface RoadmapGroup extends Heading {
  /** Every item in the group, not the page. */
  readonly count: number;
  /** The earliest start and the latest target over the whole group (YYYY-MM-DD); null when none has either. */
  readonly span: {
    readonly start: string | null;
    readonly target: string | null;
  } | null;
  readonly rows: readonly RoadmapRow[];
  /** The group's next page: GridQuery's `group` with column "all". */
  readonly after: string | null;
  /** Over the group's items, not its page. */
  readonly sums: Sums | null;
}

/**
 * GET /views/:n/roadmap's query: the grid's (verticalGroupBy unused; a group's next page is its cell
 * "all"), with unsaved start and target fields (null: the view's), and the window the milestones are
 * listed for (null: all). Every row comes whatever the window: GitHub's roadmap lists each item.
 */
interface RoadmapQuery extends GridQuery {
  readonly startField: number | null;
  readonly targetField: number | null;
  /** Unsaved markers (the Markers menu); null: the view's. */
  readonly markers: readonly RoadmapMarker[] | null;
  /** YYYY-MM-DD, inclusive. */
  readonly window: { readonly from: string; readonly to: string } | null;
}

/**
 * A roadmap's one read (GET /views/:n/roadmap, GridQuery's overrides and paging): the grid's groups as
 * bars, the iterations its start, target and markers name, and its items' milestones with due dates.
 * The window and zoom are the web's: everything here is the view's, whatever the window.
 */
interface Roadmap extends Omit<Grid, "columns" | "groups" | "applied"> {
  readonly applied: Grid["applied"] & {
    readonly startField: number | null;
    readonly targetField: number | null;
    readonly markers: readonly RoadmapMarker[];
  };
  readonly groups: readonly RoadmapGroup[];
  readonly iterations: readonly {
    readonly fieldId: number;
    readonly name: string;
    readonly iterations: readonly FieldIteration[];
  }[];
  readonly milestones: readonly {
    readonly title: string;
    readonly dueOn: string;
    readonly repo: string;
  }[];
}

/** A view page's one read (GET /views/:n/page): a roadmap's when the applied layout is one, else a grid. */
type ViewPage =
  | { readonly kind: "grid"; readonly grid: Grid }
  | { readonly kind: "roadmap"; readonly roadmap: Roadmap };

/** GET /views/:n/items (GitHub's view items): the filter applied, in the view's order, a page. */
interface ViewItemsQuery {
  readonly first: number;
  readonly after: string | null;
  /** As ItemsQuery's. */
  readonly texts: boolean;
}

/** GET /items: a page of items in order. */
interface ItemsQuery {
  readonly archived: Archived;
  readonly first: number;
  readonly after: string | undefined;
  /**
   * The page's texts will be asked for: it ends before its items come from more than
   * MAX_TEXT_REPOS repositories, so one GET /items/texts answers them all. The next page goes on.
   */
  readonly texts: boolean;
}

/** The most repositories one GET /items/texts reads: one call each. */
const MAX_TEXT_REPOS = 20;

/** GET /items/texts: what each item's issue or pull request says now; one the caller can't read isn't here. */
interface ItemTexts {
  readonly texts: readonly { readonly itemId: number; readonly body: string }[];
}

/**
 * GET /items/contains: which of one repository's issue and pull request numbers are items here, the
 * archived ones included, in ascending order. None for a repository the caller doesn't read.
 */
interface Contains {
  readonly numbers: readonly number[];
}

/** As many of `items`, in order, as come from at most MAX_TEXT_REPOS repositories. */
function withinTextRepos(items: readonly ItemVal[]): readonly ItemVal[] {
  const repos = new Set<number>();
  const past = items.findIndex((i) => {
    const f = contentFacts(i.content);
    if (f !== undefined) repos.add(f.repoId);
    return repos.size > MAX_TEXT_REPOS;
  });
  return past === -1 ? items : items.slice(0, past);
}

/** The most items a cell's page holds. */
const MAX_PER_CELL = 50;
/**
 * A page of groups ends at this many groups, or before the group that would take its rows past
 * this many: a Project of many small groups fits one page, and no answer grows with the Project.
 */
const MAX_GROUPS = 100;
const MAX_GROUP_ROWS = 500;

/** An item's place in a page: `<position>:<itemId>`, base64url, opaque to the caller (`after`). */
function itemCursor(item: ItemVal): string {
  return btoa(String(item.position) + ":" + String(item.itemId))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * What a field's or an item's route answers beside its own value: the Project and its fields, so a
 * front shapes GitHub's answer (its URLs, an item's values by field) from the one call.
 */
interface Framed {
  readonly project: ProjectVal;
  readonly fields: readonly FieldVal[];
}

type FramedField = Framed & { readonly field: FieldVal };
/** How many items, archived ones too, have a value in a field: what deleting it would lose. */
/** The most values GET /fields/:id/use counts, so its rows don't grow with the Project: past it,
 *  `used` is this and a page says "or more". */
const FIELD_USE_COUNTED = 1_000;

interface FieldUse {
  /** Items with a value in it, counted up to FIELD_USE_COUNTED. */
  readonly used: number;
  /** By option or iteration id, where the field has them; one no item has isn't here. */
  readonly usedBy: Readonly<Record<string, number>>;
}
/** GET /fields/:id/use's answer, a writer's. */
type FramedFieldUse = FramedField & FieldUse;
type FramedItem = Framed & { readonly item: ItemVal };
/** A write's answer: the item now, and what it changed as it was (ItemBefore). */
type ChangedItem = FramedItem & { readonly before: ItemBefore };
type FramedItems = Framed & { readonly page: Page<ItemVal> };
/**
 * GET /views/:n/items's answer: the page, with the view it's of and every view (≤ MAX_VIEWS), so
 * one call draws a view and its tabs. View 0 asks for the first view.
 */
type FramedViewItems = FramedItems & {
  readonly view: ViewVal;
  readonly views: readonly ViewVal[];
};
/** The archived items, and what the caller may do here: a writer brings them back. */
type FramedArchive = FramedItems & { readonly role: ProjectRole };
/** The items a POST /archive changed, as they are now; one gone, or already so, isn't among them. */
type FramedArchived = Framed & { readonly items: readonly ItemVal[] };

/** A page of a list: `after` the cursor of the last row shown; null at the end. */
interface Page<T> {
  readonly rows: readonly T[];
  readonly total: number;
  readonly after: string | null;
}

/** The most rows a page holds (GitHub's `first` and `per_page` ≤ 100). */
const MAX_PAGE = 100;
/** The most fields a Project has (GitHub's 50). */
const MAX_FIELDS = 50;
/** The most options a single select has. */
const MAX_OPTIONS = 50;
/** The most items a Project holds, archived included (GitHub's 50,000). */
const MAX_ITEMS = 50_000;
/**
 * The most open items a Project filters, sorts by a field, groups, sums, charts or auto-archives
 * from: those work from a copy of its open items kept in memory (projects-sql.ts selectLiveItems),
 * which at 50,000 took 3.5 s and some 60 MB. Past this, they answer `tooLarge` (or, in the
 * background, stand paused) until a stored index serves them; views in the Project's order work.
 */
const MAX_COPIED_ITEMS = 10_000;

/** What a read that needs the copy says past MAX_COPIED_ITEMS. */
const tooLarge = (open: number): string =>
  "This Project has " +
  open.toLocaleString("en-US") +
  " open items. Filtering, sorting by a field, grouping and sums need at most " +
  MAX_COPIED_ITEMS.toLocaleString("en-US") +
  " for now. Views in the Project's order work.";
/** The most issues one POST /items/batch adds (GitHub's Add item from repository). */
const MAX_BATCH_ADD = 50;
/** The longest title and body, GitHub's: an issue's. */
const MAX_TITLE = 256;
const MAX_BODY = 65_536;

/** Which items a list shows. */
type Archived = "no" | "yes" | "all";

/** The binding as far as the client uses it, and the seal it acts with. */
interface ProjectAccess {
  readonly ProjectDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

export type {
  AutoAddPatch,
  AutoAddSave,
  AutoAddVal,
  AutoArchiveSave,
  AutoArchiveVal,
  OfferAnswer,
  CellKey,
  RepoPermission,
  FilterError,
  Grid,
  GridCell,
  GridColumn,
  GridGroup,
  GridPage,
  GridQuery,
  Roadmap,
  RoadmapEnd,
  RoadmapGroup,
  RoadmapQuery,
  RoadmapRow,
  Slice,
  Sums,
  ViewPage,
  ViewTab,
  GridRow,
  Heading,
  ViewItemsQuery,
  ContentExtras,
  LinkedPull,
  Reviewer,
  ReviewWord,
  JoinAnswer,
  ItemsAdd,
  FramedItemsAdded,
  BatchJoin,
  BatchJoinAnswer,
  ColumnSettings,
  FieldSums,
  FramedView,
  FramedViews,
  FramedCollaborators,
  FramedAccess,
  RoadmapMarker,
  RoadmapSettings,
  RoadmapZoom,
  SortDirection,
  ViewCreate,
  ViewLayout,
  ViewPatch,
  ViewSort,
  ViewVal,
  Archived,
  ContentFacts,
  FactsAnswer,
  FactsTold,
  ItemStatus,
  CustomFieldType,
  ItemsQuery,
  ItemTexts,
  Contains,
  DraftAdd,
  ChartLayout,
  ChartSave,
  ChartVal,
  Insights,
  ItemState,
  BurnupRange,
  BurnupQuery,
  BurnupPoint,
  Burnup,
  InsightsQuery,
  ProjectCopy,
  ProjectTemplate,
  TemplateDraft,
  TemplateField,
  TemplateView,
  FramedWorkflows,
  WorkflowKind,
  WorkflowPatch,
  WorkflowVal,
  ItemConvert,
  DraftFacts,
  FieldCreate,
  FieldIteration,
  FieldOption,
  FieldPatch,
  ColumnPatch,
  OptionPatch,
  FieldType,
  FieldVal,
  Framed,
  FieldUse,
  FramedField,
  FramedFieldUse,
  ChangedItem,
  FramedItem,
  ArchiveQuery,
  ArchiveSet,
  FramedArchive,
  FramedArchived,
  FramedItems,
  FramedViewItems,
  ItemAdd,
  ItemContent,
  StandingAnswer,
  StoredContent,
  ItemBefore,
  ItemMove,
  NamedSet,
  ItemPatch,
  ItemVal,
  ItemValue,
  IterationConfig,
  IterationSave,
  OptionColor,
  OptionSave,
  Page,
  ProjectAccess,
  ProjectCreate,
  ProjectPatch,
  ProjectPerson,
  ProjectRole,
  ProjectStanding,
  Collaborator,
  CollaboratorSet,
  ProjectVal,
  ProjectView,
  ValueSet,
};
export {
  MAX_COPIED_ITEMS,
  ITEM_STATES,
  itemStateOf,
  BURNUP_RANGES,
  MAX_STATE_ROWS,
  BURNUP_DAILY_DAYS,
  tooLarge,
  WORKFLOWS,
  ARCHIVE_EVERY,
  ARCHIVE_SOON,
  AUTO_ARCHIVE_DEFAULT,
  MAX_ARCHIVE_PASS,
  MAX_AUTO_ADDS,
  CHART_LAYOUTS,
  MAX_CHARTS,
  MAX_CHART_KEYS,
  MAX_COPIED_DRAFTS,
  MAX_GROUPS,
  MAX_GROUP_ROWS,
  MAX_PER_CELL,
  COLUMNS_DEFAULT,
  LAYOUTS,
  MAX_FILTER,
  MAX_VIEW_NAME,
  MAX_VIEWS,
  ROADMAP_DEFAULT,
  SUMS_DEFAULT,
  ZOOMS,
  itemCursor,
  COLORS,
  CUSTOM_TYPES,
  MAX_BODY,
  MAX_FIELDS,
  MAX_ITEM_LINKED,
  MAX_ITEM_REVIEWERS,
  MAX_ITEMS,
  FIELD_USE_COUNTED,
  MAX_BATCH_ADD,
  MAX_OPTIONS,
  MAX_PAGE,
  MAX_TITLE,
  ROLE_RANK,
  REPO_RANK,
  MAX_COLLABORATORS,
  MAX_STANDING_REPOS,
  MAX_TEXT_REPOS,
  withinTextRepos,
  contentFacts,
  projectName,
};
