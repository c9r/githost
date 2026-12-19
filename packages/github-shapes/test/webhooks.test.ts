import assert from "node:assert/strict";
import type { Shaping } from "../src/people.ts";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import type { Account } from "../src/users.ts";
import {
  changesOf,
  deliveryBody,
  deliveryGuid,
  deliveryRequest,
  deliveryShape,
  hookShape,
  hubSignature,
  issueCommentPayload,
  pingBody,
  pullRequestPayload,
  repositoryObject,
  reviewCommentPayload,
  webhookEvents,
  type DeliveryFacts,
  type EventFacts,
  type HookFacts,
  type HookRepoFacts,
  type SubjectKind,
  type WebhookEvent,
} from "../src/webhooks.ts";

// Repo's fixtures (apps/repo/test/fixtures/repo-values.ts), as literals.
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const OWNER = { accountId: 11, ownerId: null };
const OID_A = "a".repeat(40);
const OID_M = "c".repeat(40);
const ZERO = "0".repeat(40);
const PULL_CLOSED: WebhookEvent = { event: "pull_request", action: "closed" };

const PEOPLE = new Map<number, Account>([
  [11, { id: 11, login: "rita", type: "User" }],
  [
    44,
    {
      id: 44,
      login: "rita/fixer",
      type: "Bot",
      owner: { login: "rita", type: "User" },
    },
  ],
]);
const s: Shaping = {
  origin: "https://githost.test",
  repo: { id: 1001, owner: "rita", name: "web" },
  people: (id) => {
    const a = PEOPLE.get(id);
    if (a === undefined) throw new Error("no account " + id);
    return a;
  },
};
const HOOKS = "https://githost.test/api/v3/repos/rita/web/hooks";

const repo: HookRepoFacts = {
  repoId: 1001,
  ownerId: 11,
  name: "web",
  visibility: "public",
  description: "The site",
  homepage: null,
  defaultBranch: "main",
  parentId: null,
  settings: {
    hasIssues: true,
    hasProjects: true,
    hasWiki: false,
    archived: false,
  },
  createdAt: T0,
  updatedAt: T0,
  pushedAt: T0,
};

const webhook: HookFacts = {
  webhookId: 1,
  name: "web",
  active: true,
  events: ["push", "pull_request"],
  config: {
    url: "https://hooks.example/githost",
    contentType: "json",
    insecureSsl: false,
    hasSecret: true,
  },
  lastResponse: { code: 200, status: "active", message: "OK" },
  createdAt: T0,
  updatedAt: T0,
};

/** Cut, and not redeliverable. */
const delivery: DeliveryFacts = {
  deliveryId: 1,
  guid: "0b1c2d3e-0000-4000-8000-000000000001",
  webhookId: 1,
  event: "push",
  action: null,
  redelivery: false,
  statusCode: 200,
  status: "OK",
  durationMs: 87,
  deliveredAt: T0 + 5000,
  request: {
    headers: { "X-GitHub-Event": "push" },
    payload: '{"ref":"refs/heads/main"',
    cut: 2_000_000,
  },
  response: {
    headers: { "content-type": "text/plain" },
    payload: "ok",
    cut: null,
  },
};

const event: EventFacts = {
  type: "pulls.closed",
  actor: OWNER,
  subject: { kind: "pull", id: "3" },
  payload: { number: 3, method: "squash", oid: OID_M },
};

void describe("hooks and deliveries", () => {
  void it("shapes a hook with its secret masked", () => {
    const h = hookShape(s, webhook);
    assert.equal(h.type, "Repository");
    assert.equal(h.url, HOOKS + "/1");
    assert.equal(h.ping_url, HOOKS + "/1/pings");
    assert.equal(h.deliveries_url, HOOKS + "/1/deliveries");
    assert.deepEqual(h.config, {
      content_type: "json",
      insecure_ssl: "0",
      url: "https://hooks.example/githost",
      secret: "********",
    });
    assert.deepEqual(h.last_response, {
      code: 200,
      status: "active",
      message: "OK",
    });
    const bare = hookShape(s, {
      ...webhook,
      config: { ...webhook.config, hasSecret: false },
    });
    assert.equal("secret" in bare.config, false);
  });

  void it("shows a cut delivery's request as text ending in the cut marker", () => {
    const d = deliveryShape(s, delivery, true);
    assert.equal(d.id, 1);
    assert.equal(d.duration, 0.087);
    assert.equal(d.delivered_at, "2026-12-14T12:00:05Z");
    assert.equal(d.repository_id, 1001);
    assert.equal(d.installation_id, null);
    assert.equal("url" in d && d.url, HOOKS + "/1/deliveries/1");
    assert.ok("request" in d);
    assert.equal(
      d.request.payload,
      '{"ref":"refs/heads/main"\n[githost: cut at 24 of 2,000,000 characters]',
    );
    assert.deepEqual(d.response, {
      headers: { "content-type": "text/plain" },
      payload: "ok",
    });
    const whole = deliveryShape(
      s,
      {
        ...delivery,
        request: {
          ...delivery.request,
          payload: '{"ref":"refs/heads/main"}',
          cut: null,
        },
      },
      true,
    );
    assert.ok("request" in whole);
    assert.deepEqual(whole.request.payload, { ref: "refs/heads/main" });
    assert.equal("request" in deliveryShape(s, delivery, false), false);
  });
});

void describe("delivery bodies", () => {
  void it("names GitHub's events and actions for Repo's", () => {
    const of = (type: string, kind: SubjectKind, payload = {}) =>
      webhookEvents({ type, subject: { kind, id: "1" }, payload });
    assert.deepEqual(webhookEvents(event), [
      { event: "pull_request", action: "closed" },
    ]);
    assert.deepEqual(of("issues.opened", "issue"), [
      { event: "issues", action: "opened" },
    ]);
    assert.deepEqual(of("comments.created", "issue-comment"), [
      { event: "issue_comment", action: "created" },
    ]);
    assert.deepEqual(of("comments.created", "review-comment"), [
      { event: "pull_request_review_comment", action: "created" },
    ]);
    assert.deepEqual(of("pulls.synchronized", "pull"), [
      { event: "pull_request", action: "synchronize" },
    ]);
    assert.deepEqual(of("pulls.base_changed", "pull"), [
      { event: "pull_request", action: "edited" },
    ]);
    assert.deepEqual(of("merge_queue.added", "pull"), [
      { event: "pull_request", action: "enqueued" },
    ]);
    assert.deepEqual(of("pulls.review_dismissed", "pull"), [
      { event: "pull_request_review", action: "dismissed" },
    ]);
    assert.deepEqual(of("pulls.review_submitted", "review"), [
      { event: "pull_request_review", action: "submitted" },
    ]);
    assert.deepEqual(of("pulls.thread_resolved", "review-comment"), [
      { event: "pull_request_review_thread", action: "resolved" },
    ]);
    assert.deepEqual(of("suites.completed", "suite"), [
      { event: "check_suite", action: "completed" },
    ]);
    assert.deepEqual(of("repo.forked", "repo"), [
      { event: "fork", action: null },
    ]);
    assert.deepEqual(of("statuses.created", "status"), [
      { event: "status", action: null },
    ]);
    assert.deepEqual(of("webhooks.created", "webhook"), []);
    assert.deepEqual(of("issues.label_edited", "label"), [
      { event: "label", action: "edited" },
    ]);
    assert.deepEqual(of("issues.label_restored", "label"), []);
    assert.deepEqual(of("issues.milestone_opened", "milestone"), [
      { event: "milestone", action: "opened" },
    ]);
    assert.deepEqual(of("issues.milestone_restored", "milestone"), []);
    assert.deepEqual(of("members.removed", "member"), [
      { event: "member", action: "removed" },
    ]);
    assert.deepEqual(of("protection.created", "protection"), [
      { event: "branch_protection_rule", action: "created" },
    ]);
  });

  void it("sends nothing for what GitHub has no action for, or sends already", () => {
    const of = (type: string, kind: SubjectKind) =>
      webhookEvents({ type, subject: { kind, id: "1" }, payload: {} });
    // A title's change is in pulls.edited; a merge's close is pulls.closed.
    for (const type of [
      "pulls.renamed",
      "pulls.merged",
      "pulls.head_deleted",
      "pulls.head_restored",
      "pulls.restored",
      "decisions.asked",
    ])
      assert.deepEqual(of(type, "pull"), [], type);
    for (const type of [
      "issues.renamed",
      "issues.restored",
      "issues.reaction_created",
      "decisions.decided",
    ])
      assert.deepEqual(of(type, "issue"), [], type);
    assert.deepEqual(of("issues.reaction_created", "issue-comment"), []);
    assert.deepEqual(of("issues.comment_restored", "issue-comment"), []);
    assert.deepEqual(of("repo.restored", "repo"), []);
  });

  void it("says what a release's publishing or edit was, as GitHub's actions do", () => {
    const of = (type: string, payload: Record<string, unknown>) =>
      webhookEvents({
        type,
        subject: { kind: "release", id: "1" },
        payload,
      }).map((w) => w.action);
    assert.deepEqual(of("releases.created", { was: { draft: true } }), [
      "created",
    ]);
    assert.deepEqual(of("releases.published", { was: { prerelease: false } }), [
      "published",
      "released",
    ]);
    assert.deepEqual(of("releases.published", { was: { prerelease: true } }), [
      "published",
      "prereleased",
    ]);
    assert.deepEqual(of("releases.edited", {}), ["edited"]);
    assert.deepEqual(of("releases.edited", { unpublished: true }), [
      "edited",
      "unpublished",
    ]);
    assert.deepEqual(of("releases.edited", { released: true }), [
      "edited",
      "released",
    ]);
    assert.deepEqual(of("releases.deleted", {}), ["deleted"]);
  });

  void it("says what a repository's edit was: renamed, made private or public, or edited", () => {
    const of = (payload: Record<string, unknown>) =>
      webhookEvents({
        type: "repo.edited",
        subject: { kind: "repo", id: "1" },
        payload,
      }).map((w) => w.action);
    assert.deepEqual(of({ renamedFrom: null, visibilityFrom: null }), [
      "edited",
    ]);
    assert.deepEqual(
      of({
        renamedFrom: "old",
        visibilityFrom: "public",
        visibility: "private",
      }),
      ["renamed", "privatized"],
    );
    assert.deepEqual(of({ visibilityFrom: "private", visibility: "public" }), [
      "publicized",
    ]);
  });

  void it("sends a push for every ref moved, and a create or delete with it", () => {
    const ref = (old: string, now: string) =>
      webhookEvents({
        type: "refs.pushed",
        subject: { kind: "ref", id: "refs/heads/main" },
        payload: { ref: "refs/heads/main", old, new: now, forced: false },
      }).map((w) => w.event);
    assert.deepEqual(ref(OID_A, OID_M), ["push"]);
    assert.deepEqual(ref(ZERO, OID_M), ["push", "create"]);
    assert.deepEqual(ref(OID_A, ZERO), ["push", "delete"]);
  });

  void it("adds repository and sender to the merged pull's payload", () => {
    const pull = { number: 3, state: "closed", merged: true };
    const body = deliveryBody(
      s,
      event,
      PULL_CLOSED,
      repo,
      pullRequestPayload("closed", 3, pull),
    );
    assert.equal(body["action"], "closed");
    assert.equal(body["number"], 3);
    assert.deepEqual(body["pull_request"], pull);
    assert.deepEqual(body["repository"], repositoryObject(s, repo));
    assert.equal("organization" in body, false);
    const sender = body["sender"];
    assert.ok(
      typeof sender === "object" && sender !== null && "login" in sender,
    );
    assert.equal(sender.login, "rita");
  });

  void it("carries GitHub's full repository, without a reader's permissions", () => {
    const r = repositoryObject(s, repo);
    assert.equal(r.full_name, "rita/web");
    assert.equal(r.default_branch, "main");
    assert.equal(r.description, "The site");
    assert.equal(r.owner.login, "rita");
    assert.equal(r.clone_url, "https://githost.test/rita/web.git");
    assert.equal("permissions" in r, false);
  });

  void it("writes a push's repository as GitHub does: times in seconds, the owner's name and email", () => {
    const body = deliveryBody(
      s,
      event,
      { event: "push", action: null },
      repo,
      {},
    );
    const whole = repositoryObject(s, repo);
    assert.deepEqual(body["repository"], {
      ...whole,
      owner: {
        ...whole.owner,
        name: "rita",
        email: "11+rita@noreply.githost.test",
      },
      created_at: Math.floor(repo.createdAt / 1000),
      pushed_at:
        repo.pushedAt === null ? null : Math.floor(repo.pushedAt / 1000),
      stargazers: 0,
      master_branch: "main",
    });
  });

  void it("falls back to the event's own payload, and leaves out the sender of work done for no one", () => {
    const body = deliveryBody(
      s,
      { ...event, actor: null },
      PULL_CLOSED,
      repo,
      null,
    );
    assert.equal(body["action"], "closed");
    assert.equal(body["oid"], OID_M);
    assert.equal("sender" in body, false);
  });

  void it("assembles the conversation's envelopes with an edit's changes", () => {
    const edited: EventFacts = {
      type: "comments.edited",
      actor: OWNER,
      subject: { kind: "issue-comment", id: "1" },
      payload: { comment: 1, number: 1, changes: { body: { from: "old" } } },
    };
    const changes = changesOf(edited);
    assert.deepEqual(changes, { body: { from: "old" } });
    const c = issueCommentPayload("edited", { id: 1 }, { number: 1 }, changes);
    assert.deepEqual(c, {
      action: "edited",
      changes: { body: { from: "old" } },
      comment: { id: 1 },
      issue: { number: 1 },
    });
    const r = reviewCommentPayload("created", { id: 2 }, { number: 3 });
    assert.deepEqual(r, {
      action: "created",
      comment: { id: 2 },
      pull_request: { number: 3 },
    });
    assert.equal(changesOf(event), undefined);
  });

  void it("pings with the hook and the repository", () => {
    const p = pingBody(s, webhook, repo);
    assert.equal(p.zen, "Keep it logically awesome.");
    assert.equal(p.hook_id, 1);
    assert.deepEqual(p.hook, hookShape(s, webhook));
    assert.equal(p.hook.config.secret, "********");
    assert.deepEqual(p.repository, repositoryObject(s, repo));
  });
});

void describe("delivery requests", () => {
  const hmac = (alg: string, secret: string, body: string) =>
    createHmac(alg, secret).update(body).digest("hex");

  void it("signs the body with HMAC-SHA256", async () => {
    const body = '{"zen":"Keep it logically awesome."}';
    const want = "sha256=" + hmac("sha256", "It's a Secret to Everybody", body);
    assert.equal(
      await hubSignature(
        new TextEncoder().encode(body),
        "It's a Secret to Everybody",
      ),
      want,
    );
    assert.equal(await hubSignature(body, "It's a Secret to Everybody"), want);
    // GitHub's documented example: "Hello, World!" with "It's a Secret to Everybody".
    assert.equal(
      await hubSignature("Hello, World!", "It's a Secret to Everybody"),
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    );
  });

  void it("builds GitHub's headers, signed over the body as sent", async () => {
    const json = JSON.stringify(
      deliveryBody(
        s,
        event,
        PULL_CLOSED,
        repo,
        pullRequestPayload("closed", 3, { number: 3 }),
      ),
    );
    const target = {
      event: "pull_request",
      guid: delivery.guid,
      hookId: 1,
      repoId: 1001,
      contentType: "json",
    } as const;
    const { headers, body } = await deliveryRequest(target, json, "shh");
    assert.equal(body, json);
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["user-agent"], "GitHub-Hookshot/githost");
    assert.equal(headers["x-github-event"], "pull_request");
    assert.equal(headers["x-github-delivery"], delivery.guid);
    assert.equal(headers["x-github-hook-id"], "1");
    assert.equal(
      headers["x-github-hook-installation-target-type"],
      "repository",
    );
    assert.equal(headers["x-github-hook-installation-target-id"], "1001");
    assert.equal(
      headers["x-hub-signature-256"],
      "sha256=" + hmac("sha256", "shh", json),
    );
    assert.equal(
      headers["x-hub-signature"],
      "sha1=" + hmac("sha1", "shh", json),
    );

    const form = await deliveryRequest(
      { ...target, contentType: "form" },
      json,
      "shh",
    );
    assert.equal(form.body, "payload=" + encodeURIComponent(json));
    assert.equal(
      form.headers["content-type"],
      "application/x-www-form-urlencoded",
    );
    assert.equal(
      form.headers["x-hub-signature-256"],
      "sha256=" + hmac("sha256", "shh", form.body),
    );

    const unsigned = await deliveryRequest(target, json);
    assert.equal("x-hub-signature-256" in unsigned.headers, false);
  });

  void it("makes one stable version-5-shaped GUID per event and hook", async () => {
    const a = await deliveryGuid("1001:42", 1);
    assert.match(
      a,
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(await deliveryGuid("1001:42", 1), a);
    assert.notEqual(await deliveryGuid("1001:42", 2), a);
  });
});
