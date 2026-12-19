// GitHub's repository webhooks (docs/api/v3.md): the hook and delivery JSON of the REST API, the
// delivery body (an event's payload with `repository` and `sender`), the ping, the conversation's
// payload envelopes, and the request headers with their HMAC signatures. Pure: repo's delivery
// consumer builds the request with these from Repo's values (apps/repo's Webhooks and Events
// types). Ported from the gateway's hooks/store.ts, hooks/api.ts, hooks/conversation.ts,
// hooks/deliver.ts and the ping in repo.ts prepareDelivery.
import { orgListShape } from "./orgs.ts";
import type { Role } from "./permissions.ts";
import { isBranchOrTag, isZeroOid } from "./push.ts";
import { repoUnscopedShape, type RepoFacts } from "./repos.ts";
import { iso } from "./time.ts";
import { simpleUser } from "./users.ts";
import type { Shaping } from "./people.ts";
import { gitIdentity } from "@githost/lib/git-identity";

/** The parts of Repo's Webhooks.Val the hook shapes read. */
export interface HookFacts {
  readonly webhookId: number;
  readonly name: "web";
  readonly active: boolean;
  readonly events: readonly string[];
  readonly config: {
    readonly url: string;
    readonly contentType: "json" | "form";
    readonly insecureSsl: boolean;
    readonly hasSecret: boolean;
  };
  readonly lastResponse: {
    readonly code: number | null;
    readonly status: string;
    readonly message: string | null;
  };
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A delivery's request or response as Repo stores it (Webhooks.DeliveryHalf). */
export interface DeliveryHalfFacts {
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: string | null;
  /** The body's length when it was longer than what's stored. */
  readonly cut: number | null;
}

/** The parts of Repo's Webhooks.DeliveryVal the delivery shape reads. */
export interface DeliveryFacts {
  readonly deliveryId: number;
  readonly guid: string;
  readonly webhookId: number;
  readonly event: string;
  readonly action: string | null;
  readonly redelivery: boolean;
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly deliveredAt: number | null;
  readonly request: DeliveryHalfFacts;
  readonly response: DeliveryHalfFacts;
}

/**
 * What a Repo event is about: Repo's Events.SubjectKind, closed, so the mapping to GitHub's
 * events below is exhaustive (a kind Repo adds fails to compile here until it's mapped).
 */
export type SubjectKind =
  | "repo"
  | "ref"
  | "issue"
  | "issue-comment"
  | "pull"
  | "review"
  | "review-comment"
  | "release"
  | "run"
  | "job"
  | "suite"
  | "check"
  | "status"
  | "webhook"
  | "label"
  | "milestone"
  | "protection"
  | "member"
  /** A commit: provenance's session attached by API. */
  | "commit"
  /** The budget an agent here spends from. */
  | "budget";

/** The parts of Repo's Events.Val a delivery body reads. */
export interface EventFacts {
  /** `<aspect>.<action>`: `issues.opened`, `pulls.merged`, `refs.pushed`. */
  readonly type: string;
  readonly actor: { readonly accountId: number } | null;
  readonly subject: { readonly kind: SubjectKind; readonly id: string };
  readonly payload: { readonly [key: string]: unknown };
}

/** The parts of Repo's Repo.Val the webhook's repository object reads. */
export interface HookRepoFacts extends RepoFacts {
  readonly ownerId: number;
}

const hooksApi = (s: Shaping): string =>
  s.origin + "/api/v3/repos/" + s.repo.owner + "/" + s.repo.name + "/hooks";

const configShape = (c: HookFacts["config"]) => ({
  content_type: c.contentType,
  insecure_ssl: c.insecureSsl ? "1" : "0",
  url: c.url,
  ...(c.hasSecret ? { secret: "********" } : {}),
});

/** GitHub's repository webhook (`GET /repos/:owner/:repo/hooks/:id`). The secret shows as a mask. */
export function hookShape(s: Shaping, h: HookFacts) {
  const url = hooksApi(s) + "/" + h.webhookId;
  return {
    type: "Repository",
    id: h.webhookId,
    name: h.name,
    active: h.active,
    events: h.events,
    config: configShape(h.config),
    updated_at: iso(h.updatedAt),
    created_at: iso(h.createdAt),
    url,
    test_url: url + "/test",
    ping_url: url + "/pings",
    deliveries_url: url + "/deliveries",
    last_response: {
      code: h.lastResponse.code,
      status: h.lastResponse.status,
      message: h.lastResponse.message,
    },
  };
}

/** A stored body: as stored, and when it was cut, a marker saying of how many characters. */
function storedText(h: DeliveryHalfFacts): string | null {
  if (h.payload === null || h.cut === null) return h.payload;
  const n = (x: number) => x.toLocaleString("en-US");
  return (
    h.payload +
    "\n[githost: cut at " +
    n(h.payload.length) +
    " of " +
    n(h.cut) +
    " characters]"
  );
}

/** A request body as GitHub shows it: parsed JSON, or the text when it isn't JSON (a cut one). */
function requestPayload(h: DeliveryHalfFacts): unknown {
  const text = storedText(h);
  if (text === null || h.cut !== null) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return text;
  }
}

/** A delivery in the hook's log: the summary in a list, with its request and response when `full`. */
export function deliveryShape(s: Shaping, d: DeliveryFacts, full: boolean) {
  const summary = {
    id: d.deliveryId,
    guid: d.guid,
    delivered_at: iso(d.deliveredAt),
    redelivery: d.redelivery,
    duration: d.durationMs / 1000,
    status: d.status,
    status_code: d.statusCode,
    event: d.event,
    action: d.action,
    installation_id: null,
    repository_id: s.repo.id,
    throttled_at: null,
  };
  return full
    ? {
        ...summary,
        url: hooksApi(s) + "/" + d.webhookId + "/deliveries/" + d.deliveryId,
        request: {
          headers: d.request.headers,
          payload: requestPayload(d.request),
        },
        response: {
          headers: d.response.headers,
          payload: storedText(d.response),
        },
      }
    : summary;
}

/** What an issue and a pull request share. A title's change is in `edited`, so `renamed` sends nothing. */
const CONVERSATION = [
  "opened",
  "edited",
  "closed",
  "reopened",
  "labeled",
  "unlabeled",
  "assigned",
  "unassigned",
  "milestoned",
  "demilestoned",
  "locked",
  "unlocked",
] as const;

const COMMENT_ACTIONS = ["created", "edited", "deleted"] as const;

/**
 * Every event githost tells of, under GitHub's name for it, with its actions (none for one GitHub
 * gives no action). The mapping below can send nothing else, so this is all a webhook can be sent;
 * and a register.ts hears by the same names (apps/hooks), so an event added here reaches both.
 */
export const WEBHOOK_EVENTS = {
  push: [],
  create: [],
  delete: [],
  fork: [],
  status: [],
  issues: [...CONVERSATION, "deleted", "typed", "untyped"],
  // GitHub's: told on both ends, the parent's (sub_issue_*) and the sub-issue's (parent_issue_*).
  sub_issues: [
    "sub_issue_added",
    "sub_issue_removed",
    "parent_issue_added",
    "parent_issue_removed",
  ],
  // GitHub's: told on both ends, the blocked issue's (blocked_by_*) and its blocker's (blocking_*).
  issue_dependencies: [
    "blocked_by_added",
    "blocked_by_removed",
    "blocking_added",
    "blocking_removed",
  ],
  issue_comment: COMMENT_ACTIONS,
  pull_request: [
    ...CONVERSATION,
    "ready_for_review",
    "converted_to_draft",
    "review_requested",
    "review_request_removed",
    "auto_merge_enabled",
    "auto_merge_disabled",
    "synchronize",
    "enqueued",
    "dequeued",
  ],
  pull_request_review: ["submitted", "edited", "dismissed"],
  pull_request_review_comment: COMMENT_ACTIONS,
  pull_request_review_thread: ["resolved", "unresolved"],
  release: [
    "created",
    "published",
    "edited",
    "deleted",
    "prereleased",
    "released",
    "unpublished",
  ],
  repository: [
    "created",
    "deleted",
    "transferred",
    "edited",
    "renamed",
    "publicized",
    "privatized",
  ],
  workflow_run: ["requested", "in_progress", "completed"],
  workflow_job: ["queued", "waiting", "in_progress", "completed"],
  check_suite: ["requested", "completed"],
  check_run: ["created", "completed", "rerequested"],
  label: COMMENT_ACTIONS,
  milestone: ["created", "edited", "closed", "opened", "deleted"],
  branch_protection_rule: COMMENT_ACTIONS,
  member: ["added", "edited", "removed"],
  // Ours (provenance.md): a session attached to commits by API.
  provenance: ["session_attached"],
  // Ours (v3.md): the budget an agent worked on an issue here from is used up.
  budget: ["spent"],
} as const;

export type WebhookEventName = keyof typeof WEBHOOK_EVENTS;
type ActionOf<E extends WebhookEventName> = (typeof WEBHOOK_EVENTS)[E][number];

/** An event and one of its actions, as a name: `issues.labeled`. */
export type WebhookActionName = {
  [E in WebhookEventName]: `${E}.${ActionOf<E>}`;
}[WebhookEventName];

/** A GitHub webhook event and its action (null for events without one, as `push`). */
export interface WebhookEvent {
  readonly event: string;
  readonly action: string | null;
}

/** One of WEBHOOK_EVENTS, with an action it has. */
type Listed = {
  [E in WebhookEventName]: {
    readonly event: E;
    readonly action: [ActionOf<E>] extends [never] ? null : ActionOf<E>;
  };
}[WebhookEventName];

type Mapping = (action: string, payload: EventFacts["payload"]) => Listed[];

/**
 * `event` for each of Repo's actions in `actions`, under GitHub's name for it (its own when it's
 * listed alone). Any other action has no GitHub event, so no delivery: a name GitHub doesn't have
 * would break a receiver that switches on it.
 */
const named =
  <E extends WebhookEventName>(
    to: (action: ActionOf<E>) => Listed,
    same: readonly ActionOf<E>[],
    renamed: Readonly<Record<string, ActionOf<E>>> = {},
  ): Mapping =>
  (action) => {
    const is = same.find((a) => a === action) ?? renamed[action];
    return is === undefined ? [] : [to(is)];
  };

/** Repo's comment and review actions carry their noun (`comment_created`); GitHub's don't (`created`). */
const stripped =
  (prefix: string, to: Mapping): Mapping =>
  (action, payload) =>
    to(
      action.startsWith(prefix) ? action.slice(prefix.length) : action,
      payload,
    );

const PULL = named<"pull_request">(
  (action) => ({ event: "pull_request", action }),
  [
    ...CONVERSATION,
    "ready_for_review",
    "converted_to_draft",
    "review_requested",
    "review_request_removed",
    "auto_merge_enabled",
    "auto_merge_disabled",
  ],
  {
    synchronized: "synchronize",
    base_changed: "edited",
    // merge_queue.added and .removed.
    added: "enqueued",
    removed: "dequeued",
  },
);

const ISSUES = named<"issues">(
  (action) => ({ event: "issues", action }),
  WEBHOOK_EVENTS.issues,
);

const SUB_ISSUES = named<"sub_issues">(
  (action) => ({ event: "sub_issues", action }),
  WEBHOOK_EVENTS.sub_issues,
);

const DEPENDENCIES = named<"issue_dependencies">(
  (action) => ({ event: "issue_dependencies", action }),
  WEBHOOK_EVENTS.issue_dependencies,
);

const REVIEW = named<"pull_request_review">(
  (action) => ({ event: "pull_request_review", action }),
  WEBHOOK_EVENTS.pull_request_review,
);

/** A rename, a change of who can see it, or both; any other change of its settings is `edited`. */
function repositoryEdited(p: EventFacts["payload"]): Listed[] {
  const to: Listed[] = [];
  if (typeof p["renamedFrom"] === "string")
    to.push({ event: "repository", action: "renamed" });
  if (typeof p["visibilityFrom"] === "string") {
    const was = p["visibilityFrom"] === "public";
    const is = p["visibility"] === "public";
    if (was !== is)
      to.push({
        event: "repository",
        action: is ? "publicized" : "privatized",
      });
  }
  return to.length > 0 ? to : [{ event: "repository", action: "edited" }];
}

const REPOSITORY = named<"repository">(
  (action) => ({ event: "repository", action }),
  ["created", "deleted", "transferred"],
);

const RELEASE = named<"release">(
  (action) => ({ event: "release", action }),
  ["created", "deleted"],
);

/** Whether a release event's `was` is a prerelease's. */
function isPrerelease(was: unknown): boolean {
  return (
    typeof was === "object" &&
    was !== null &&
    "prerelease" in was &&
    was.prerelease === true
  );
}

/** One mapping per subject kind: GitHub's events for Repo's, by the type's action. */
const BY_KIND: Readonly<Record<SubjectKind, Mapping>> = {
  // repo.forked is GitHub's `fork`, which has no action; the rest are `repository`'s.
  repo: (action, p) =>
    action === "forked"
      ? [{ event: "fork", action: null }]
      : action === "edited"
        ? repositoryEdited(p)
        : REPOSITORY(action, p),
  // One refs.pushed per ref moved: always a `push`, and a `create` or `delete` when it made or
  // deleted a branch or tag (GitHub sends both).
  ref: (action, p) => {
    if (action !== "pushed") return [];
    const to: Listed[] = [{ event: "push", action: null }];
    if (isBranchOrTag(p["ref"])) {
      if (isZeroOid(p["old"])) to.push({ event: "create", action: null });
      if (isZeroOid(p["new"])) to.push({ event: "delete", action: null });
    }
    return to;
  },
  issue: (action, p) =>
    action.startsWith("sub_issue_") || action.startsWith("parent_issue_")
      ? SUB_ISSUES(action, p)
      : action.startsWith("blocked_by_") || action.startsWith("blocking_")
        ? DEPENDENCIES(action, p)
        : ISSUES(action, p),
  "issue-comment": stripped(
    "comment_",
    named<"issue_comment">(
      (action) => ({ event: "issue_comment", action }),
      WEBHOOK_EVENTS.issue_comment,
    ),
  ),
  // A merge closes its pull, and that pulls.closed is GitHub's `closed` with `merged` true: the
  // pulls.merged beside it sends nothing. A dismissal is recorded on the pull, and is the review's.
  pull: (action, p) =>
    action === "review_dismissed" ? REVIEW("dismissed", p) : PULL(action, p),
  review: stripped("review_", REVIEW),
  "review-comment": (action, p) =>
    action === "thread_resolved" || action === "thread_unresolved"
      ? [
          {
            event: "pull_request_review_thread",
            action: action === "thread_resolved" ? "resolved" : "unresolved",
          },
        ]
      : stripped(
          "review_comment_",
          named<"pull_request_review_comment">(
            (action) => ({ event: "pull_request_review_comment", action }),
            WEBHOOK_EVENTS.pull_request_review_comment,
          ),
        )(action, p),
  // Publishing is GitHub's `published` and then `released`, or `prereleased` for a prerelease (`was`
  // is the release as it was published). An edit that unpublished a release, or made a published
  // prerelease a release, says so beside its `edited` (releases-ops.ts updateRelease).
  release: (action, p) => {
    const one = (a: ActionOf<"release">): Listed => ({
      event: "release",
      action: a,
    });
    if (action === "published")
      return [
        one("published"),
        one(isPrerelease(p["was"]) ? "prereleased" : "released"),
      ];
    if (action === "edited")
      return [
        one("edited"),
        ...(p["unpublished"] === true ? [one("unpublished")] : []),
        ...(p["released"] === true ? [one("released")] : []),
      ];
    return RELEASE(action, p);
  },
  run: named<"workflow_run">(
    (action) => ({ event: "workflow_run", action }),
    WEBHOOK_EVENTS.workflow_run,
  ),
  job: named<"workflow_job">(
    (action) => ({ event: "workflow_job", action }),
    WEBHOOK_EVENTS.workflow_job,
  ),
  suite: named<"check_suite">(
    (action) => ({ event: "check_suite", action }),
    WEBHOOK_EVENTS.check_suite,
  ),
  check: named<"check_run">(
    (action) => ({ event: "check_run", action }),
    WEBHOOK_EVENTS.check_run,
  ),
  status: () => [{ event: "status", action: null }],
  // A hook's own changes are no delivery.
  webhook: () => [],
  // Repo's are issues.label_created and issues.milestone_closed; a restore is ours alone.
  label: stripped(
    "label_",
    named<"label">(
      (action) => ({ event: "label", action }),
      WEBHOOK_EVENTS.label,
    ),
  ),
  milestone: stripped(
    "milestone_",
    named<"milestone">(
      (action) => ({ event: "milestone", action }),
      WEBHOOK_EVENTS.milestone,
    ),
  ),
  protection: named<"branch_protection_rule">(
    (action) => ({ event: "branch_protection_rule", action }),
    WEBHOOK_EVENTS.branch_protection_rule,
  ),
  member: named<"member">(
    (action) => ({ event: "member", action }),
    WEBHOOK_EVENTS.member,
  ),
  // provenance.session_attached: ours, as provenance.md names it.
  commit: named<"provenance">(
    (action) => ({ event: "provenance", action }),
    WEBHOOK_EVENTS.provenance,
  ),
  // budget.spent: ours, as v3.md names it.
  budget: named<"budget">(
    (action) => ({ event: "budget", action }),
    WEBHOOK_EVENTS.budget,
  ),
};

/**
 * GitHub's events and actions for one of Repo's events, by its subject's kind and its type's
 * action: none for an event no webhook is sent for, and more than one for a ref made or deleted.
 */
export function webhookEvents(
  ev: Pick<EventFacts, "type" | "subject" | "payload">,
): readonly WebhookEvent[] {
  const dot = ev.type.indexOf(".");
  const action = dot < 0 ? "" : ev.type.slice(dot + 1);
  if (action === "") return [];
  return BY_KIND[ev.subject.kind](action, ev.payload);
}

/**
 * The repository object every payload carries: GitHub's full one, without a reader's permissions. A
 * bare name (no owner) is the acceptance namespace's, cloned without one.
 */
export function repositoryObject(s: Shaping, r: HookRepoFacts) {
  const { owner, name } = s.repo;
  const full =
    owner === "acceptance" && !name.includes("/") ? name : owner + "/" + name;
  return repoUnscopedShape(r, {
    origin: s.origin,
    owner: s.people(r.ownerId),
    cloneUrl: s.origin + "/" + full + ".git",
  });
}

const seconds = (ms: number | null): number | null =>
  ms === null ? null : Math.floor(ms / 1000);

/**
 * A push's `repository`, which GitHub writes as it did before its API: times in seconds since the
 * epoch, the owner with a name and an email, and the default branch as `master_branch` too.
 */
function pushedRepository(s: Shaping, r: HookRepoFacts) {
  const whole = repositoryObject(s, r);
  const owner = s.people(r.ownerId);
  return {
    ...whole,
    owner: { ...whole.owner, ...gitIdentity(owner.login, owner.id, s.origin) },
    created_at: seconds(r.createdAt),
    pushed_at: seconds(r.pushedAt),
    stargazers: whole.stargazers_count,
    master_branch: whole.default_branch,
  };
}

/**
 * A delivery's body: the event's own payload (`shaped`, from the helpers here and in push.ts,
 * ci.ts and releases.ts), with `repository`, `organization` (an organization's repository) and
 * `sender`. `shaped` is null when what the event is about has gone: then the event's action and its
 * payload as Repo recorded it. An event done for no one has no sender.
 */
export function deliveryBody(
  s: Shaping,
  ev: EventFacts,
  w: WebhookEvent,
  repo: HookRepoFacts,
  shaped: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> {
  const { action } = w;
  const owner = s.people(repo.ownerId);
  return {
    ...(action !== null ? { action } : {}),
    ...(shaped ?? ev.payload),
    repository:
      w.event === "push"
        ? pushedRepository(s, repo)
        : repositoryObject(s, repo),
    ...(owner.type === "Organization"
      ? { organization: orgListShape(s.origin, owner) }
      : {}),
    ...(ev.actor === null
      ? {}
      : { sender: simpleUser(s.origin, s.people(ev.actor.accountId)) }),
  };
}

/** The `ping` body sent when a hook is made or pinged. */
export function pingBody(s: Shaping, h: HookFacts, repo: HookRepoFacts) {
  return {
    zen: "Keep it logically awesome.",
    hook_id: h.webhookId,
    hook: hookShape(s, h),
    repository: repositoryObject(s, repo),
  };
}

/** The event's `changes` (an edit's old values), when its payload has them. */
export function changesOf(
  ev: Pick<EventFacts, "payload">,
): { readonly [key: string]: unknown } | undefined {
  const c = ev.payload["changes"];
  if (typeof c !== "object" || c === null || Array.isArray(c)) return undefined;
  return { ...c };
}

const head = (action: string | null, changes: unknown) => ({
  ...(action !== null ? { action } : {}),
  ...(changes !== undefined ? { changes } : {}),
});

/** `issue_comment`: `{action, changes?, comment, issue}`, from the comment and issue as REST shapes them. */
export function issueCommentPayload<C, I>(
  action: string | null,
  comment: C,
  issue: I,
  changes?: unknown,
) {
  return { ...head(action, changes), comment, issue };
}

/** `pull_request_review_comment`: `{action, changes?, comment, pull_request}`. */
export function reviewCommentPayload<C, P>(
  action: string | null,
  comment: C,
  pull: P,
  changes?: unknown,
) {
  return { ...head(action, changes), comment, pull_request: pull };
}

/** `issues`: `{action, changes?, issue}`. */
export function issuesPayload<I>(action: string, issue: I, changes?: unknown) {
  return { ...head(action, changes), issue };
}

/** `label`: `{action, changes?, label}`. */
export function labelPayload<L>(action: string, label: L, changes?: unknown) {
  return { ...head(action, changes), label };
}

/** `milestone`: `{action, changes?, milestone}`. */
export function milestonePayload<M>(
  action: string,
  milestone: M,
  changes?: unknown,
) {
  return { ...head(action, changes), milestone };
}

/** GitHub's older `permission`, which has three levels: maintain is `write`, triage `read`. */
const permissionOf = (role: Role | null): string | null =>
  role === "maintain" ? "write" : role === "triage" ? "read" : role;

/** `member`: `{action, changes?, member}`; `changes` the role given, or what it replaced. */
export function memberPayload<M>(
  action: string,
  member: M,
  role: { readonly from: Role | null; readonly to: Role | null },
) {
  const [from, to] = [permissionOf(role.from), permissionOf(role.to)];
  const changes =
    action === "added"
      ? { permission: { to }, role_name: { to: role.to } }
      : action === "edited"
        ? { old_permission: { from }, permission: { from, to } }
        : undefined;
  return { ...head(action, changes), member };
}

/** `pull_request`: `{action, number, changes?, pull_request}`. */
export function pullRequestPayload<P>(
  action: string,
  number: number,
  pull: P,
  changes?: unknown,
) {
  return { ...head(action, changes), number, pull_request: pull };
}

/** `pull_request_review`: `{action, review, pull_request}`. */
export function pullRequestReviewPayload<R, P>(
  action: string,
  review: R,
  pull: P,
) {
  return { action, review, pull_request: pull };
}

/** A delivery GUID that's the same for every attempt of one event to one hook (idempotency). */
export async function deliveryGuid(
  eventKey: string,
  hookId: number,
): Promise<string> {
  const d = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(eventKey + "/" + hookId),
    ),
  );
  const h = hex(d.subarray(0, 16));
  const variant = ((parseInt(h.slice(16, 17), 16) & 3) | 8).toString(16);
  return (
    h.slice(0, 8) +
    "-" +
    h.slice(8, 12) +
    "-5" +
    h.slice(13, 16) +
    "-" +
    variant +
    h.slice(17, 20) +
    "-" +
    h.slice(20, 32)
  );
}

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * `X-Hub-Signature-256` (or with SHA-1, the older `X-Hub-Signature`): `sha256=` and the hex
 * HMAC of the body as sent, keyed with the hook's secret.
 */
export async function hubSignature(
  body: Uint8Array<ArrayBuffer> | string,
  secret: string,
  alg: "SHA-256" | "SHA-1" = "SHA-256",
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: alg },
    false,
    ["sign"],
  );
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  return (alg === "SHA-256" ? "sha256=" : "sha1=") + hex(mac);
}

/** Where and what a delivery is, for its headers. */
export interface DeliveryTarget {
  readonly event: string;
  readonly guid: string;
  readonly hookId: number;
  readonly repoId: number;
  readonly contentType: "json" | "form";
}

/**
 * A delivery's request: its headers (GitHub's `X-GitHub-*`, and with a secret, both signatures of
 * the body as sent) and that body (the JSON, or for a form hook, `payload=` and the JSON encoded).
 */
export async function deliveryRequest(
  t: DeliveryTarget,
  json: string,
  secret?: string,
): Promise<{ headers: Record<string, string>; body: string }> {
  const body =
    t.contentType === "form" ? "payload=" + encodeURIComponent(json) : json;
  const headers: Record<string, string> = {
    "content-type":
      t.contentType === "form"
        ? "application/x-www-form-urlencoded"
        : "application/json",
    "user-agent": "GitHub-Hookshot/githost",
    "x-github-event": t.event,
    "x-github-delivery": t.guid,
    "x-github-hook-id": String(t.hookId),
    "x-github-hook-installation-target-type": "repository",
    "x-github-hook-installation-target-id": String(t.repoId),
  };
  if (secret !== undefined) {
    const bytes = new TextEncoder().encode(body);
    headers["x-hub-signature-256"] = await hubSignature(bytes, secret);
    headers["x-hub-signature"] = await hubSignature(bytes, secret, "SHA-1");
  }
  return { headers, body };
}
