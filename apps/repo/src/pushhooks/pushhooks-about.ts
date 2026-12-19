// What an event is about, read from the body a webhook would be sent for it, and how githost says so:
// what a run records as its cause, what a notice links to and is gathered by, and the words after a
// hook's name on what it writes ("when ines labeled #12"). Pure.
import type { RunCause } from "@githost/hooks/types";
import type { WebhookEvent } from "@githost/github-shapes/webhooks";
import type { Landing } from "./pushhooks.ts";

type Body = Readonly<Record<string, unknown>>;

interface About {
  readonly subject: RunCause["subject"];
  /** Its page, under the repository's: `/issues/12`; "" for the repository itself. */
  readonly path: string;
  /** What a notice about it is gathered by, when the hook doesn't say. */
  readonly key: string;
  /** What happened, and who did it: `when ines labeled #12`. */
  readonly credit: string;
  /** The commit it's a build's event of, which has many; null: not a build's. */
  readonly build: string | null;
}

const object = (v: unknown): Body =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : {};

/** A string or number at `keys`, as text; "" without one (its subject has gone). */
function at(body: Body, ...keys: readonly string[]): string {
  const last = keys.at(-1) ?? "";
  const v = keys.slice(0, -1).reduce((o, k) => object(o[k]), body)[last];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}

/** `text`, or `other` where it's "". */
const or = (text: string, other: string): string =>
  text === "" ? other : text;

/** The login of whoever did it, as the body names them. */
const senderOf = (body: Body): string =>
  or(at(body, "sender", "login"), "ghost");

/** An event's name with its action: `issues.labeled`, `push`. */
const nameOf = (w: WebhookEvent): string =>
  w.action === null ? w.event : `${w.event}.${w.action}`;

/** What someone did, where GitHub's name for it doesn't read as a sentence. */
const DID: Readonly<Record<string, string>> = {
  "issue_comment.created": "commented on",
  "issue_comment.edited": "edited a comment on",
  "issue_comment.deleted": "deleted a comment on",
  "pull_request_review.submitted": "reviewed",
  "pull_request_review.edited": "edited a review of",
  "pull_request_review.dismissed": "dismissed a review of",
  "pull_request_review_comment.created": "commented on",
  "pull_request_review_comment.edited": "edited a comment on",
  "pull_request_review_comment.deleted": "deleted a comment on",
  "pull_request_review_thread.resolved": "resolved a thread on",
  "pull_request_review_thread.unresolved": "reopened a thread on",
  unlabeled: "took a label off",
  milestoned: "set the milestone of",
  demilestoned: "took the milestone off",
  synchronize: "pushed to",
  ready_for_review: "asked for review of",
  converted_to_draft: "made a draft of",
  review_requested: "asked for a review of",
  review_request_removed: "withdrew a review request on",
  auto_merge_enabled: "turned on auto-merge for",
  auto_merge_disabled: "turned off auto-merge for",
  enqueued: "queued the merge of",
  dequeued: "took out of the merge queue",
};

/** How far a build or a check had got. */
const REACHED: Readonly<Record<string, string>> = {
  requested: "was asked for",
  queued: "was queued",
  created: "was created",
  waiting: "began waiting",
  in_progress: "started",
  completed: "finished",
  rerequested: "was asked for again",
};

const REPOSITORY_DID: Readonly<Record<string, string>> = {
  edited: "changed the settings",
  publicized: "made the repository public",
  privatized: "made the repository private",
};

const short = (sha: string): string => sha.slice(0, 10);

function aboutOf(w: WebhookEvent, body: Body, draft: boolean): About {
  const who = senderOf(body);
  const action = w.action ?? "";
  switch (w.event) {
    case "push": {
      const ref = at(body, "ref");
      return {
        subject: { type: "ref", id: ref },
        path: `/commits/${at(body, "after")}`,
        key: ref,
        credit: `on ${who}'s push`,
        build: null,
      };
    }
    case "create":
    case "delete": {
      const ref = at(body, "ref");
      return {
        subject: { type: or(at(body, "ref_type"), "ref"), id: ref },
        path: "",
        key: ref,
        credit: `when ${who} ${w.event}d ${ref}`,
        build: null,
      };
    }
    case "release": {
      const tag = at(body, "release", "tag_name");
      // A draft's tag is its writers' to know, and these words go wherever the hook sends them.
      if (draft)
        return {
          subject: { type: "release", id: tag },
          path: "/releases",
          key: "release",
          credit: `when ${who} ${action} a draft release`,
          build: null,
        };
      return {
        subject: { type: "release", id: tag },
        path: `/releases/tags/${tag.split("/").map(encodeURIComponent).join("/")}`,
        key: or(tag, "release"),
        credit: `when ${who} ${action} release ${tag}`,
        build: null,
      };
    }
    case "workflow_run":
    case "workflow_job":
    case "check_suite":
    case "check_run": {
      const id = at(body, w.event, "id");
      const sha = at(body, w.event, "head_sha");
      const run =
        w.event === "workflow_run"
          ? id
          : w.event === "workflow_job"
            ? at(body, w.event, "run_id")
            : "";
      const what = w.event.startsWith("workflow") ? "build" : "check";
      const name = at(body, w.event, "name");
      return {
        subject: { type: w.event, id },
        path: run === "" ? `/commits/${sha}` : `/actions/runs/${run}`,
        key: or(short(sha), w.event),
        credit: `when ${who}'s ${what}${name === "" ? "" : ` ${name}`} ${REACHED[action] ?? action}`,
        build: or(sha, id),
      };
    }
    case "status": {
      const sha = at(body, "sha");
      return {
        subject: { type: "commit", id: sha },
        path: `/commits/${sha}`,
        key: or(short(sha), "status"),
        credit: `when ${who} set ${at(body, "context")} to ${at(body, "state")} on ${short(sha)}`,
        build: sha,
      };
    }
    case "budget": {
      const n = at(body, "issue", "number");
      const path = at(body, "issue", "path");
      return {
        subject: { type: "issue", id: or(n, path) },
        path: n === "" ? "" : `/issues/${n}`,
        key: n === "" ? or(path, "budget") : `#${n}`,
        credit: `when the budget ${who} spends from was used up`,
        build: null,
      };
    }
    case "fork":
    case "repository":
      return {
        subject: {
          type: "repository",
          id: at(body, "repository", "full_name"),
        },
        path: "",
        key: "repository",
        credit: `when ${who} ${
          w.event === "fork"
            ? "forked the repository"
            : (REPOSITORY_DID[action] ?? `${action} the repository`)
        }`,
        build: null,
      };
    default: {
      // An issue's and a pull request's, and their comments' and reviews'. GitHub's issue_comment
      // has a pull request as an issue with a `pull_request`.
      const pull =
        "pull_request" in body || "pull_request" in object(body["issue"]);
      const n = or(
        at(body, "issue", "number"),
        at(body, "pull_request", "number"),
      );
      return {
        subject: { type: pull ? "pull_request" : "issue", id: n },
        path: `/${pull ? "pulls" : "issues"}/${n}`,
        key: `#${n}`,
        credit: `when ${who} ${DID[nameOf(w)] ?? DID[action] ?? action} #${n}`,
        build: null,
      };
    }
  }
}

/**
 * What every act of a mod says of itself (MECHANISMS.md §7, "Who answers for it"): the mod, its
 * repository, the event and who caused it. Read from the body the run was given (its `repository`),
 * so it names the repository as a webhook would.
 */
interface ModLine {
  /** `owner/name`. */
  readonly repo: string;
  /** The repository's page, for the link to the hook. */
  readonly url: string;
  /** GitHub's name for the event, with its action (`issues.opened`), or "its daily schedule". */
  readonly event: string;
  /** Who caused it; null for a schedule, which nobody did. */
  readonly by: string | null;
  /** The commit that landed the register.ts that ran, and by whom, as it stood then; null: unknown. */
  readonly landed: {
    readonly login: string | null;
    readonly commit: string;
  } | null;
}

function modOf(
  event: string,
  body: Body,
  by: string | null,
  landing: Landing | null,
): ModLine {
  return {
    repo: at(body, "repository", "full_name"),
    url: at(body, "repository", "html_url"),
    event,
    by,
    landed:
      landing === null
        ? null
        : { login: landing.act.login, commit: landing.new },
  };
}

/** Markdown's own characters in a name, escaped. */
const escaped = (s: string): string => s.replace(/[\\`*_[\]()<>#|~!]/g, "\\$&");

/**
 * "mod [routeIssue](…/blob/<sha>/.githost/register.ts) in acme/web, on issues.opened by ines ·
 * ana answers for it": the hook linked at the version that ran, and whoever githost saw push or
 * merge that version (the ref log's, never a commit's author line), or that githost didn't see.
 */
function modLine(mod: ModLine, hook: string): string {
  const { landed } = mod;
  const name =
    mod.url === "" || landed === null
      ? escaped(hook)
      : `[${escaped(hook)}](${mod.url}/blob/${landed.commit}/.githost/register.ts)`;
  const where = mod.repo === "" ? "" : ` in ${escaped(mod.repo)}`;
  const by = mod.by === null ? "" : ` by ${escaped(mod.by)}`;
  return `mod ${name}${where}, on ${escaped(mod.event)}${by} · ${answersFor(mod, escaped)}`;
}

/** "ana answers for it", as plain text unless `shown` makes it Markdown. */
function answersFor(
  mod: ModLine,
  shown: (s: string) => string = (s) => s,
): string {
  const login = mod.landed?.login ?? null;
  return login === null
    ? "githost didn't see who put it in place"
    : `${shown(login)} answers for it`;
}

export type { About, ModLine };
export { aboutOf, answersFor, modLine, modOf, nameOf, senderOf };
