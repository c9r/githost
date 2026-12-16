// The record aspect's types: the repository's Markdown record as githost reads it (projects with
// their status and plan files, issue files with their comment files, decision files), indexed from
// git by the engine's record pass and kept in this Domain's SQL. The files are the truth; the
// index is derived and rebuilt from git when it's lost. Principals are account ids: a commit's
// author is the account its email names on this host, or null (its name is still shown).
import type * as Answers from "../answers/answers.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import type { JobKit } from "../runner-queue/runner-queue.ts";
import type * as ViewsFile from "./record-views-file.ts";

/** Front matter as the index reads it: top-level strings and lists. */
type Front = Readonly<Record<string, string | readonly string[]>>;

/** A commit's author: the account its email names here (null when none), and its git name. */
interface RecordWho {
  readonly accountId: Repo.AccountId | null;
  readonly name: string;
}

/** A commit: sha, subject, time (ms; git's are whole seconds) and author. */
interface RecordCommit {
  readonly sha: string;
  readonly subject: string;
  readonly at: number;
  readonly author: RecordWho;
  readonly merge?: true;
}

/** A commit as a file's row keeps it: which, when, by whom. */
interface Signed {
  readonly sha: string;
  readonly at: number;
  readonly author: RecordWho;
}

/** An activity row: a commit, its branch, and the deepest project holding its work. */
interface Activity extends RecordCommit {
  readonly branch: string;
  readonly project: string;
}

/** A status document: its markdown (at most 16 KiB), rendered, and its last change. */
interface Doc {
  readonly path: string;
  readonly branch: string;
  readonly markdown: string | null;
  readonly html: string | null;
  readonly truncated: boolean;
  readonly tooLarge: number | null;
  readonly last: RecordCommit | null;
}

/** A project's branch (`project/{name}`) against the default branch. */
interface ProjectBranch {
  readonly name: string;
  readonly sha: string;
  readonly ahead: number;
  readonly behind: number;
  /** Either count stopped at the engine's walk cap. */
  readonly capped: boolean;
  readonly aheadCapped: boolean;
  readonly behindCapped: boolean;
  readonly last: RecordCommit;
  readonly statusLine: string | null;
}

/** A project: a directory holding a status or plan file; the root is "", its parent null. */
interface Project {
  readonly path: string;
  readonly name: string;
  /**
   * The name it was started with ("Coast path" for `coast-path`): its status file's heading, when
   * that's what the folder is named for; otherwise null, and it goes by `name`.
   */
  readonly title: string | null;
  readonly parent: string | null;
  readonly statusPath: string | null;
  readonly statusLine: string | null;
  readonly plan: { readonly path: string; readonly heading: string } | null;
  readonly last: RecordCommit | null;
  readonly authors: readonly RecordWho[];
  readonly branch: ProjectBranch | null;
}

/** A branch of the repository against the default branch (the root page only). */
interface Branch {
  readonly name: string;
  readonly sha: string;
  readonly ahead: number;
  readonly behind: number;
  /** Either count stopped at the engine's walk cap. */
  readonly capped: boolean;
  readonly aheadCapped: boolean;
  readonly behindCapped: boolean;
  readonly last: RecordCommit;
}

/** A line under a "For you" heading in a status or plan file. */
interface ForYou {
  readonly path: string;
  readonly branch: string;
  readonly project: string | null;
  readonly line: number;
  readonly text: string;
  readonly last: RecordCommit | null;
}

/**
 * `.githost/config` as the pass read it: the status and plan file names, the projects' include and
 * exclude patterns, the project branch pattern (null: off) and the issue and decision folders.
 */
interface Config {
  readonly status: readonly string[];
  readonly plan: readonly string[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly branch: string | null;
  readonly issues: string | null;
  readonly decisions: string | null;
}

/** What one pass stores whole (record_summary.body). */
interface Stored {
  readonly config: Config;
  /** Days its sessions' transcripts are kept: 0 for none, null for githost's default. */
  readonly transcriptDays: number | null;
  /** The folder its roles are in; null for the convention's. */
  readonly roles: string | null;
  /** The default branch has a `.githost/` directory: what makes `issues/` mean issues. */
  readonly marked: boolean;
  readonly ref: string | null;
  readonly builtFrom: string | null;
  readonly configError: string | null;
  readonly configWarnings: readonly string[];
  readonly status: Doc | null;
  readonly plan: { readonly path: string; readonly heading: string } | null;
  readonly projectsTruncated: boolean;
  readonly notes: readonly {
    readonly path: string;
    readonly project: string | null;
    readonly heading: string;
    readonly last: RecordCommit;
  }[];
  readonly branches: readonly Branch[];
  readonly branchesTotal: number;
  readonly activity: readonly Activity[];
  readonly forYou: readonly ForYou[];
}

/** GET /record/guide?role=: a role's guide, read at `commit` from `files`, in order. */
interface Guide {
  readonly role: string;
  readonly commit: string;
  readonly files: readonly string[];
  /** It was longer than the limit, and cut. */
  readonly cut: boolean;
  readonly text: string;
  /** What the program gives its agents beyond githost's own, read at the same commit; null for nothing. */
  readonly kit: JobKit | null;
}

/** GET /record/transcripts: days kept, 0 for none, null for githost's default. */
interface Transcripts {
  readonly days: number | null;
  /** Why the config didn't parse (`line N: …`), so `days` says nothing; null when it did. */
  readonly error: string | null;
}

/**
 * GET /record (?project=): the root's page, or one project's. `pending` until the first pass is
 * stored. A project page carries its own status document and activity, and its sub-projects.
 */
interface Summary extends Omit<Stored, "transcriptDays" | "roles" | "marked"> {
  readonly pending: boolean;
  readonly computedAt: number | null;
  readonly project: ProjectPage | null;
  readonly projects: readonly ProjectPage[];
  readonly projectsTotal: number;
  /** The agents who have worked in the repository, as ProjectList has them. */
  readonly workers: readonly number[];
  /** The root's branches past the ones listed (branchesTotal is all of them). */
  readonly branchesTruncated: boolean;
  /** A project page: its activity and its sub-projects', on any branch, newest first. */
  readonly projectActivity: readonly Activity[];
  /** A project page: more commits than PAGE_ACTIVITY (the rest are in its git log). */
  readonly activityMore: boolean;
  /** Decision files in the page's project and below; null without `decisions:` in the config. */
  readonly decisions: Decisions | null;
  /** The viewer's open issues in the page's project and below; null without `issues:`. */
  readonly issues: Issues | null;
}

/** A decision file on a page, with its facts (who decided, whether that's known, feedback). */
interface Decision extends RecordFile {
  readonly decision: DecisionFacts;
}

/**
 * A page's decisions. Open ones are those whose `decided:` is empty, newest first; `forYou` is the
 * open ones waiting on the viewer: `for:` names them (or names nobody and they administer the
 * repository), or they asked it (added the file) and someone else has left feedback.
 */
interface Decisions {
  readonly open: readonly Decision[];
  readonly openTotal: number;
  readonly forYou: readonly Decision[];
  /** Most recently decided first, at most DECISIONS_DECIDED; `decidedMore` past them. */
  readonly decided: readonly Decision[];
  readonly decidedMore: boolean;
}

/**
 * The viewer's open issues: `assignees:` names their login (case aside, an "@" allowed) and
 * `state:` isn't the closed value. Newest first, at most ASSIGNED; `forYouMore` past them.
 */
/** An issue file the viewer is assigned, with where its project's schema puts it. */
interface ForYouIssue extends RecordFile {
  /** Its state value (its board column); null without one. */
  readonly column: string | null;
  /** Its due date (YYYY-MM-DD, the schema's due key); null without one. */
  readonly due: string | null;
  /** Due before today (UTC). */
  readonly pastDue: boolean;
  /** Its rank as written (the schema's rank key); null without one. */
  readonly rank: string | null;
  /** How many comment files it has. */
  readonly comments: number;
}

interface Issues {
  readonly forYou: readonly ForYouIssue[];
  readonly forYouMore: boolean;
}

/** A project on a page: with how many projects are below it, at any depth. */
interface ProjectPage extends Project {
  readonly below: number;
}

/**
 * GET /record/projects (?under=&after=): the projects at and below `under` (the root: every one,
 * itself first), in path order after `after`, at most PROJECTS_PAGE; `next` the cursor past them.
 */
interface ProjectList {
  readonly projects: readonly ProjectPage[];
  readonly next: string | null;
  /** The pass stopped at its cap of projects (record.rs MAX_PROJECTS): some folders aren't listed. */
  readonly truncated: boolean;
  /** The agents who have worked in the repository, the latest first (at most WORKERS), by account. */
  readonly workers: readonly number[];
  /** No pass has been stored yet. */
  readonly pending: boolean;
}

/** POST /record/projects: a project to make, `name` under `parent` ("" the root). */
interface NewProject {
  readonly name: string;
  readonly parent: string;
}

/**
 * A project made: its status file's path and the commit that added it. Where the default branch
 * takes only pull requests, the commit is on a branch of its own (`project/<slug>`) and `pull` is
 * the pull request that proposes it; otherwise both are null.
 */
interface ProjectMade {
  readonly path: string;
  readonly commit: string;
  readonly branch: string | null;
  readonly pull: number | null;
}

/**
 * Who reads a page: a repository admin (`owner`) sees its for-you lines and the decisions `for:`
 * leaves to nobody; `accountId` and `login` (owner/name for an agent) find what's theirs. Anonymous:
 * null both.
 */
interface Viewer {
  readonly owner: boolean;
  readonly accountId: Repo.AccountId | null;
  readonly login: string | null;
}

type FileKind =
  | "issue"
  | "comment"
  | "decision"
  | "issue_readme"
  | "decision_readme"
  | "issue_schema";

/**
 * An index file. `added` is the commit that added it and `changed` the newest that changed it,
 * null where the engine's walks didn't reach them (unknown, never guessed); `edited` is whether
 * they're different commits. An issue has its `number` (the repository's one sequence), a comment
 * its `id` and its `issue` file's path.
 */
interface RecordFile {
  readonly path: string;
  /** Its blob as the index read it: a write's `base`. Null only for a folder's README or schema file. */
  readonly oid: string | null;
  readonly project: string;
  readonly kind: FileKind;
  readonly number: number | null;
  readonly id: number | null;
  readonly issue: string | null;
  readonly title: string;
  readonly front: Front;
  readonly state: string | null;
  readonly branch: string | null;
  readonly diverged: boolean;
  readonly added: Signed | null;
  readonly changed: Signed | null;
  readonly edited: boolean;
  /** A comment githost wrote that asked agents to look now (issues-reach.ts); absent otherwise. */
  readonly reach?: readonly Issues.ReachMark[];
}

/** A file with its body (the text after the front matter; cut at 16 KiB, `bodyTruncated`). */
interface RecordFileFull extends RecordFile {
  readonly body: string;
  readonly bodyTruncated: boolean;
}

/**
 * The commit that set a decision's `decided:`, and who pushed it here (provenance's commit_pushes,
 * the first push of it): null when no push of it is recorded, as for a commit from before, and
 * when one is recorded without the pusher's account.
 */
interface Decided extends Signed {
  readonly pushedBy: Repo.Actor | null;
  /** The app the decider's connection answered through (a chat), by the name they approved; or null. */
  readonly app: string | null;
}

/** A decision file's own facts: who decided (the commit that gave the answer), asked, gave feedback. */
interface DecisionFacts {
  readonly oid: string | null;
  readonly decided: Decided | null;
  readonly known: boolean;
  readonly feedback: Signed | null;
}

/** One commit in an issue file's history: what it changed of state, assignees, labels and rank. */
interface HistoryEntry {
  readonly sha: string;
  readonly at: number;
  readonly author: RecordWho;
  readonly changed: Readonly<
    Record<
      string,
      {
        readonly old: string | readonly string[] | null;
        readonly new: string | readonly string[] | null;
      }
    >
  >;
  readonly body: boolean;
  readonly comments: readonly string[];
  readonly created: boolean;
}

/** The issue an issue file's `parent:` names. */
interface ParentRef {
  /**
   * The key's value, resolved like a Markdown link from the file, else as the same path from the
   * top (RecordBoard.parentNamed); as written when it's in neither place (`found` false).
   */
  readonly path: string;
  /** Whether the index holds an issue there; when it doesn't, the link dangles. */
  readonly found: boolean;
  readonly title: string | null;
  readonly state: "open" | "closed" | null;
  /** A dangling link: where the issue at `path` was moved to (record_renames), else null. */
  readonly movedTo: string | null;
}

/** One of an issue's direct children. */
interface ChildItem {
  readonly path: string;
  readonly number: number | null;
  readonly title: string;
  readonly state: "open" | "closed";
  /** Its state value as written (its board column); null without one. */
  readonly column: string | null;
  readonly assignees: readonly string[];
  readonly due: string | null;
}

/** An issue's children (the issues whose `parent:` names it) and its whole subtree's states. */
interface Children {
  /** Issues in the subtree, at any depth (of the first SUBTREE_ROWS walked). */
  readonly total: number;
  /** The subtree has more than SUBTREE_ROWS: `total`, `counts` and `closed` are of those only. */
  readonly incomplete: boolean;
  /** The subtree by state value (`""`: none), and how many are closed. */
  readonly counts: Readonly<Record<string, number>>;
  readonly closed: number;
  /** Its direct children, at most CHILDREN by path; `more` past them. */
  readonly items: readonly ChildItem[];
  readonly more: boolean;
  /** Open direct children due after this issue's own due date, earliest first, at most LATE. */
  readonly late: readonly {
    readonly path: string;
    readonly title: string;
    readonly due: string;
  }[];
  readonly lateMore: boolean;
  /** Issues whose `parent:` still names a path this issue was moved from: "update N links". */
  readonly stale: {
    readonly count: number;
    readonly paths: readonly string[];
  };
}

/**
 * What the reader may do with the file, by role: every record write is a commit on the default
 * branch, so each is contents:write there, save that on an issue githost commits a comment, or a
 * close or reopen (triage), for someone with a role here who can't (RecordNumbers.writerOf). Hints for the page's controls, never grants: the write itself checks again, and the
 * branch's protection or an agent's path and ref grants can still refuse it.
 */
interface ConversationViewer {
  /** The repository's administrator: whom a decision file asks when its `for:` names nobody. */
  readonly admin: boolean;
  readonly write: boolean;
  readonly comment: boolean;
  readonly triage: boolean;
}

/**
 * The keys an issue's project's schema reads (record-schema.ts effectiveSchema): its state key and
 * closed value, and its due, parent and rank keys, so a page can read the front and the history.
 */
interface IssueKeys {
  readonly state: {
    readonly key: string;
    /** What reopening writes: the schema's first state; null when its state key has no enum (reopening removes the key). */
    readonly open: string | null;
    readonly closed: string;
  };
  readonly due: string;
  readonly parent: string;
  readonly rank: string;
}

/** GET /record/file?path=: a file, and for an issue its comments (oldest first) and history. */
interface Conversation {
  readonly file: RecordFileFull;
  readonly decision: DecisionFacts | null;
  /** Who has been told a decision's answer, and what they said back; null while it's open. */
  readonly after: Answers.After | null;
  readonly comments: readonly RecordFileFull[];
  readonly commentsMore: boolean;
  /** Every comment the index holds on the issue, not only the page's; 0 for other files. */
  readonly commentsTotal: number;
  readonly history: readonly HistoryEntry[];
  /** An issue's parent, as its `parent:` names it; null without one, and for other files. */
  readonly parent: ParentRef | null;
  /** An issue's children and subtree; null for other files. */
  readonly children: Children | null;
  /** An issue's schema keys; null for other files. */
  readonly schema: IssueKeys | null;
  readonly viewer: ConversationViewer;
}

/** GET /record/files: index files of one kind under `project` (and below), by path after `after`. */
interface FilesQuery {
  readonly kind: "issue" | "decision";
  readonly project: string;
  readonly state: string | null;
  /** Open or closed by CLOSED_STATE (an issue whose `state:` is it is closed); null for both. */
  readonly is: "open" | "closed" | null;
  /** Only files whose front matter's `labels` holds this label (any case); null for any. */
  readonly label: string | null;
  /** Only files assigned this login (any case), `none` for no one, `*` for anyone; null for any. */
  readonly assignee: string | null;
  /** Only files the account opened (its first commit's author); null for any. */
  readonly author: Repo.AccountId | null;
  readonly after: string;
  readonly limit: number;
}

interface FilesPage {
  readonly items: readonly RecordFile[];
  readonly next: string | null;
  /** How many of the kind in the project and below are open and closed, by the label, assignee and author asked, whatever `state` and `is` ask. */
  readonly counts: { readonly open: number; readonly closed: number };
}

/** A board's card: an issue file placed by its schema's state key and ordered by its rank key. */
interface Card {
  readonly path: string;
  readonly project: string;
  readonly number: number | null;
  readonly title: string;
  /** Its column: its state when the schema lists it, or an unlisted state with a column of its own; null ("No state") otherwise. */
  readonly column: string | null;
  /** Its state as written; null without one. */
  readonly state: string | null;
  readonly rank: string | null;
  readonly assignees: readonly string[];
  readonly labels: readonly string[];
  /** When the file last changed (its changing commit's time); null when unknown. */
  readonly changedAt: number | null;
  readonly branch: string | null;
  readonly diverged: boolean;
  readonly comments: number;
  /** The date it's needed by (YYYY-MM-DD, the schema's due key); null without one. */
  readonly due: string | null;
  /** Open, and its date has passed (UTC). */
  readonly pastDue: boolean;
  /** When the work begins (YYYY-MM-DD, the schema's start key); null without one. */
  readonly start: string | null;
  /** Its number fields (the schema's summed ones) that hold a number. */
  readonly fields: Readonly<Record<string, number>>;
  /** Its parent issue file, resolved like a link from it, else from the top; its title when the index has it, else the value as written with a null title. */
  readonly parent: {
    readonly path: string;
    readonly title: string | null;
  } | null;
  /** The issue files the board read that name it as their parent, each by its own schema; null for none. */
  readonly children: {
    readonly total: number;
    readonly closed: number;
    readonly late: number;
  } | null;
  /**
   * Whether the page offers to move it: the viewer may write the branch the card was read from, and
   * their path grants reach the file there. A hint, as ListCard's is.
   */
  readonly movable: boolean;
  /** Why not, as a sentence to show, where the viewer writes here but not to this file: its branch is locked, protected or gone, or their access doesn't reach it. */
  readonly held: string | null;
  /**
   * A numbered issue's assignees as account ids, which the board's route names into `assignees` and
   * leaves out of what it answers (the repository holds ids, the directory their names).
   */
  readonly accounts?: readonly number[];
  /**
   * Its own project's schema, when a project below the page has one that isn't the page's: the
   * keys a move writes. Null when the page's schema applies.
   */
  readonly schema: CardSchema | null;
}

/** The keys a card's own schema moves it by, and its states (its columns). */
interface CardSchema {
  /** The card's project. */
  readonly project: string;
  readonly column: string;
  readonly order: string;
  readonly due: string;
  readonly states: readonly string[];
}

/** A page's issue folder's README: the folder's description. */
interface Description {
  readonly path: string;
  readonly markdown: string;
  /** The index keeps the first 64 KiB of it. */
  readonly truncated: boolean;
  /** Null on the default branch. */
  readonly branch: string | null;
}

interface Column {
  readonly value: string | null;
  readonly count: number;
  /**
   * The first PAGE_CARDS cards: ranked ones by rank as a number (lower first), then path; then the
   * rest, newest added first (record-board BOARD_CARDS).
   */
  readonly cards: readonly Card[];
  /** A state set that the schema doesn't list. */
  readonly unlisted: boolean;
  /** Its look, from the schema's `x-githost.columns`; null where it names none. */
  readonly color: string | null;
  readonly description: string | null;
  /** A soft limit: over it when `count` is above. */
  readonly limit: number | null;
  /** Each summed number field over every card in the column the board read, not only those shown. */
  readonly sums: Readonly<Record<string, number>>;
}

/**
 * GET /record/board (?project=, ?due=): the project's issues and those below it, in columns by its
 * schema's state values ("No state" first when any has none; states in use that the schema doesn't
 * list get columns of their own before the closed one, at most OUTSIDE_COLUMNS). Null `schema` when
 * the repository has no issue folder.
 */
/**
 * GET /record/schema: the schema a project's issues follow (record-schema.ts's effectiveSchema), its
 * text, and where the project's own file goes: commit the text there to make the schema its own.
 */
interface Schema {
  readonly project: string;
  /** The file it was read from, or "default". */
  readonly source: string;
  readonly text: string;
  readonly writeTo: string;
  readonly state: {
    readonly key: string;
    readonly values: readonly string[];
    readonly closed: string | null;
  };
  readonly rank: string;
  readonly parent: string;
  readonly due: string;
  readonly start: string;
  readonly sums: readonly string[];
  readonly warnings: readonly string[];
}

interface Board {
  readonly project: string;
  readonly schema: {
    readonly source: string;
    readonly warnings: readonly string[];
    readonly column: string;
    readonly order: string;
    readonly due: string;
    readonly start: string;
    /** The number fields each column sums, in the schema's order. */
    readonly sums: readonly string[];
    readonly states: readonly string[];
    readonly closed: string | null;
  } | null;
  readonly due: string | null;
  /** The index is being rebuilt: the cards are its last complete build. */
  readonly pending: boolean;
  readonly builtFrom: string | null;
  readonly columns: readonly Column[];
  readonly outside: readonly {
    readonly value: string;
    readonly count: number;
  }[];
  readonly outsideMore: boolean;
  /** The project has more than BOARD_SCAN issues: the board reads the first BOARD_SCAN by path. */
  readonly truncated: boolean;
  /** The view's query as applied (`?q=`); null without one. */
  readonly query: BoardQuery | null;
  /** The project's own issue folder's README; null without one. */
  readonly description: Description | null;
  /**
   * Whether the page offers to add and rename columns: the viewer can write the schema file a change
   * writes (record-schema columnsFile) on the default branch. A hint: the write checks again.
   */
  readonly columnsEditable: boolean;
}

/** GET /record/similar?title=: open issue files whose titles share words with it. */
interface Similar {
  readonly items: readonly RecordFile[];
}

/** POST /record/issues: an issue file in `project`'s issue folder. */
interface NewIssue {
  readonly project: string;
  readonly title: string;
  readonly body: string;
  /** One of the schema's states; null its first. */
  readonly state: string | null;
  /** An issue file's path in this repository, written under the schema's parent key; null for none. */
  readonly parent: string | null;
  readonly assignees: readonly string[];
  readonly labels: readonly string[];
}

/** POST /record/comments: a comment on issue file `issue`. */
interface NewComment {
  readonly issue: string;
  readonly body: string;
  /** The accounts its text mentions, in order, as the caller resolved them. */
  readonly mentions: readonly Repo.AccountId[];
  /** How mentioned agents hear it, as asked: judged by the write (issues-reach.ts). */
  readonly reach: Issues.ReachChoices;
}

/** PATCH /record/file: front-matter keys set (a value) or removed (null), and the body after the title. */
interface IssueEdit {
  readonly path: string;
  readonly base: string;
  readonly state?: string | null | undefined;
  readonly assignees?: readonly string[] | null | undefined;
  readonly labels?: readonly string[] | null | undefined;
  readonly body?: string | undefined;
}

/** Where a card goes on a board: each field given is set under its issue's own schema's key, null removing it. */
interface CardMove {
  readonly path: string;
  readonly column?: string | null | undefined;
  readonly rank?: string | null | undefined;
  readonly start?: string | null | undefined;
  readonly due?: string | null | undefined;
  readonly assignees?: readonly string[] | null | undefined;
}
/** PATCH /record/cards: a move, with the cards it renumbers, all on one branch, in one commit. */
interface CardMoves {
  /** What was done, for the commit's message: `<said>: <the first card's title>`. */
  readonly said: string;
  /** The card moved first, then any renumbered to make room. 1 to CARD_MOVES. */
  readonly cards: readonly CardMove[];
}

/** POST /record/promote: issue file `path`'s unticked checklist item `item` made a child issue. */
interface Promotion {
  readonly path: string;
  /** The issue file's blob as the caller read it: a change since is a 409. */
  readonly base: string;
  readonly item: string;
  /** The child's title; the item's text when not given. */
  readonly title: string;
  readonly body: string;
}

/** POST and PATCH /record/board/columns: a column added (before `before`, else before the last), or renamed. */
/** A column's details as a change sets them: each present one set, null clearing it. */
interface ColumnSet {
  readonly color?: string | null;
  readonly description?: string | null;
  readonly limit?: number | null;
}

/**
 * A board's columns changed: one added; one edited (renamed to `to`, its issues moved with it,
 * and its details set); or one removed (only an empty one, never the last, which closes).
 */
type ColumnChange =
  | { readonly add: string; readonly before: string | null }
  | {
      readonly from: string;
      readonly to: string | null;
      readonly set: ColumnSet;
    }
  | { readonly remove: string };

/** A question to file as a decision (POST /record/decisions, record-ask.ts). */
interface Question {
  readonly path: string;
  readonly title: string;
  /** Markdown. */
  readonly question: string;
  readonly options: readonly string[];
  readonly recommend: string | null;
  /** Whom it asks, by login; none: the repository's administrators. */
  readonly for: readonly string[];
  /** What choosing an option means, in Markdown. */
  readonly means: ReadonlyMap<string, string>;
  /** The commit's message, used only where the asker could push it themselves. */
  readonly message: string | null;
}

/** A question filed: its file, and the commit that added it. */
interface Asked {
  readonly path: string;
  readonly commit: string;
}

/** A columns change's answer: the schema file written, the columns now, and the issues moved. */
interface ColumnsWritten {
  readonly project: string;
  readonly schema: string;
  readonly columns: readonly string[];
  readonly moved: number;
  readonly commit: string;
}

/** Issues one column rename moves, at most: one commit, one engine read with the schema file. */
const COLUMN_MOVES = 50;
/** The most cards one move writes. */
const CARD_MOVES = 50;

/** Issue files one "Closes #n" job closes, at most (the gateway's CLOSE_BATCH): one read, one commit. */
const CLOSE_BATCH = 20;
/** Issue files one POST /record/issues opens, at most (the gateway's BATCH): one commit. */
const ISSUES_BATCH = 20;

/** A "Closes #n" job for issue files: the numbers, and what closed them. */
interface CloseFiles {
  readonly numbers: readonly number[];
  /** The pull request whose merge closes them; null for a commit pushed straight to the branch. */
  readonly pull: number | null;
  /** The commit that reached the default branch. */
  readonly commit: string;
}

/** A card in a board's list layout (`?layout=list`): one flat list, dated first. */
interface ListCard {
  readonly path: string;
  readonly project: string;
  readonly number: number | null;
  readonly title: string;
  /** Its state as written; null without one. */
  readonly state: string | null;
  /** Its column: its state when the schema lists it, else null. */
  readonly column: string | null;
  readonly start: string | null;
  readonly due: string | null;
  /** Open (not in the closed state) and due before today. */
  readonly pastDue: boolean;
  /** Its rank as written (a board's order, compared as a number when it is one); null without one. */
  readonly rank: string | null;
  /** Its parent issue file, resolved like a link from it, else from the top; its title when the index has it, else the value as written with a null title. */
  readonly parent: {
    readonly path: string;
    readonly title: string | null;
  } | null;
  /** The issue files among those read that name it as their parent. */
  readonly children: {
    readonly total: number;
    readonly closed: number;
    readonly late: number;
  };
  readonly assignees: readonly string[];
  readonly labels: readonly string[];
  /**
   * Whether the page offers to change its dates: the viewer has contents:write on the default
   * branch and the card is on it. A hint, not a promise: a path grant, a diverged file or an index
   * still catching up can still refuse the write itself, which says why.
   */
  readonly movable: boolean;
  /** Why not, as a sentence to show, where the viewer writes here but not to this file: its branch is locked, protected or gone, or their access doesn't reach it. */
  readonly held: string | null;
  /** A numbered issue's assignees as account ids, which the route names into `assignees` (Card's). */
  readonly accounts?: readonly number[];
}

/** GET /record/board?layout=list: dated cards by start, then due, then path; then, with include=undated, open undated cards by path. */
interface BoardList {
  readonly project: string;
  readonly layout: "list";
  readonly schema: {
    readonly source: string;
    readonly warnings: readonly string[];
    readonly start: string;
    readonly due: string;
    readonly states: readonly string[];
    readonly closed: string | null;
  } | null;
  readonly pending: boolean;
  readonly builtFrom: string | null;
  /** At most LIST_CARDS. */
  readonly cards: readonly ListCard[];
  /** The cursor for the next page (`after=`); null on the last. */
  readonly next: string | null;
  /** The query as applied; its text is "" without one. */
  readonly query: BoardQuery;
  /** The project has more than BOARD_SCAN issue files: the list holds only the first BOARD_SCAN by path, so later ones are missing. */
  readonly truncated: boolean;
}

/** A board's query as applied: what didn't parse, keys no card has, and how many matched of how many read. */
interface BoardQuery {
  readonly text: string;
  /** Malformed tokens, with their places in `text`: the rest of the query still applied. */
  readonly errors: readonly {
    readonly start: number;
    readonly end: number;
    readonly token: string;
    readonly message: string;
  }[];
  /** Keys the query names that no card read has, each with a likely meant one. */
  readonly strange: readonly {
    readonly key: string;
    readonly suggest: string | null;
  }[];
  /** Cards that matched, among the issue files read (at most BOARD_SCAN; `truncated` says when there were more). */
  readonly matched: number;
  readonly read: number;
}

/** A write's answer: the file, the commit, and an issue file's number (null for others). */
interface Written {
  readonly path: string;
  readonly commit: string;
  readonly number: number | null;
}

/** PATCH /record/cards: a move's first card; `commit` null for numbered issues alone, which commit nothing. */
interface Moved {
  readonly path: string;
  readonly commit: string | null;
  readonly number: number | null;
}

/** POST /record/issues with `issues`: the files opened, in order, by one commit. */
interface IssuesWritten {
  readonly commit: string;
  readonly issues: readonly Written[];
}

/** Cards a board column lists; unlisted states with columns of their own; similar issues scanned and returned. */
const PAGE_CARDS = 50;
const OUTSIDE_COLUMNS = 20;
const SIMILAR_SCAN = 500;
/** Issue files a board reads, at most: its queries' work stays bounded however many there are. */
const BOARD_SCAN = 2_000;
/** Cards a list layout's page shows, at most. */
const LIST_CARDS = 200;
const SIMILAR_MAX = 5;
/** Projects a page lists, at most; comments a conversation reads, at most; files a page lists. */
const PAGE_PROJECTS = 100;
/** A project page's activity, at most (the gateway's PAGE_ACTIVITY). */
const PAGE_ACTIVITY = 30;
const PAGE_COMMENTS = 100;
/** An issue's direct children the conversation lists, its open late ones, and the subtree it counts. */
const CHILDREN = 50;
const LATE = 20;
const SUBTREE_ROWS = 1000;
/** The moves a dangling link is followed through, and the stale links an issue lists. */
const MOVES = 8;
const STALE_PATHS = 20;
const PAGE_FILES = 100;
/** Projects one GET /record/projects lists (the gateway's PROJECTS_PAGE). */
const PROJECTS_PAGE = 100;
/** Agents who have worked here that one answer names, the latest first. */
const WORKERS = 200;
/** Open decisions a page lists, decided ones, and the viewer's assigned issues (the gateway's). */
const DECISIONS_OPEN = 20;
const DECISIONS_DECIDED = 10;
const ASSIGNED = 20;
/**
 * An issue's `state:` that closes it: the gateway's default, until repo-record ports issue schemas
 * (collab-port, plat-actors), whose `state.closed` a project may set otherwise.
 */
const CLOSED_STATE = "done";
/** An issue's `state:` when opened or reopened without a schema: the default schema's first. */
const OPEN_STATE = "todo";
/** History kept per issue file. */
const HISTORY_KEEP = 50;
/** Branch tips one pass reads, at most (record.rs MAX_TIPS). */
const MAX_TIPS = 10_000;
/** A ref update's compute waits this long, so a burst of pushes is one pass. */
const COMPUTE_DELAY_MS = 1_500;
/** Comment files' ids start above this (far above the database's). */
const COMMENT_ID_BASE = 1_500_000_000;

/** GET /record/views: the views a project's page shows, and the file they come from. */
interface Views {
  readonly project: string;
  /** The views.yaml read; null when none up the tree has one (the page shows its built-in view). */
  readonly source: string | null;
  /** Where this project's own file is, or goes; empty when the record has no issue folder yet. */
  readonly own: string;
  readonly views: readonly ViewsFile.SavedView[];
  readonly warnings: readonly string[];
}

/** POST /record/views's answer: the commit, the file written, and the view the page opens next. */
interface ViewsWritten {
  readonly path: string;
  readonly commit: string;
  readonly slug: string;
}

/** A front-matter value's type, as counts tell them apart. */
type ValueType = "string" | "number" | "date" | "list";

/** One front-matter key of a project's issues, counted (GET /record/counts). */
interface KeyCounts {
  readonly key: string;
  /** How many of the project's issues use it. */
  readonly count: number;
  /** How many use it as each type (types in use only). */
  readonly types: Partial<Record<ValueType, number>>;
  /** Its values, most used first (list items counted one by one), at most COUNTS_VALUES. */
  readonly values: readonly {
    readonly value: string;
    readonly count: number;
  }[];
  /** False when the key has more distinct values than are listed; values over COUNTS_VALUE_CHARS are never counted. */
  readonly values_complete: boolean;
}

/** What a project's issues' front matter holds, counted (main's readValueCounts). */
interface ValueCounts {
  readonly project: string;
  /** The project's own issues (not those of projects below it). */
  readonly issues: number;
  /** Keys in use, most used first, at most COUNTS_KEYS. */
  readonly keys: readonly KeyCounts[];
  /** False when more keys are in use than are listed. */
  readonly keys_complete: boolean;
  /** False when the project has more than BOARD_SCAN issues: the counts are of the first BOARD_SCAN by path. */
  readonly issues_complete: boolean;
  /** The issue index is being built: these are its last complete build's counts. */
  readonly pending: boolean;
}

/** Keys a counts read lists, and values per key: a view at read time. */
const COUNTS_KEYS = 50;
const COUNTS_VALUES = 50;
/** The longest value counted: longer ones are free text, never counted. */
const COUNTS_VALUE_CHARS = 100;

export type {
  CardMove,
  Moved,
  CardMoves,
  Asked,
  Question,
  ValueType,
  KeyCounts,
  ValueCounts,
  ForYouIssue,
  IssueKeys,
  Decided,
  ParentRef,
  ChildItem,
  Children,
  ConversationViewer,
  Views,
  ViewsWritten,
  Front,
  RecordWho as Who,
  RecordCommit as Commit,
  Signed,
  Activity,
  Doc,
  Project,
  ProjectBranch,
  Branch,
  ForYou,
  Config,
  Stored,
  Transcripts,
  Guide,
  Summary,
  ProjectPage,
  ProjectList,
  NewProject,
  ProjectMade,
  Viewer,
  FileKind,
  RecordFile as File,
  RecordFileFull as FileFull,
  DecisionFacts,
  Decision,
  Decisions,
  Issues,
  HistoryEntry,
  Conversation,
  FilesQuery,
  FilesPage,
  Card,
  CardSchema,
  Description,
  Column,
  Board,
  Schema,
  Similar,
  NewIssue,
  NewComment,
  IssueEdit,
  Promotion,
  ColumnChange,
  ColumnSet,
  BoardQuery,
  BoardList,
  ListCard,
  ColumnsWritten,
  CloseFiles,
  Written,
  IssuesWritten,
};
export {
  COUNTS_KEYS,
  COUNTS_VALUES,
  COUNTS_VALUE_CHARS,
  CLOSE_BATCH,
  ISSUES_BATCH,
  CHILDREN,
  LATE,
  SUBTREE_ROWS,
  MOVES,
  STALE_PATHS,
  COLUMN_MOVES,
  CARD_MOVES,
  PAGE_CARDS,
  OUTSIDE_COLUMNS,
  SIMILAR_SCAN,
  BOARD_SCAN,
  LIST_CARDS,
  SIMILAR_MAX,
  PAGE_PROJECTS,
  PAGE_ACTIVITY,
  PAGE_COMMENTS,
  PAGE_FILES,
  PROJECTS_PAGE,
  WORKERS,
  DECISIONS_OPEN,
  DECISIONS_DECIDED,
  ASSIGNED,
  CLOSED_STATE,
  OPEN_STATE,
  HISTORY_KEEP,
  MAX_TIPS,
  COMPUTE_DELAY_MS,
  COMMENT_ID_BASE,
};
