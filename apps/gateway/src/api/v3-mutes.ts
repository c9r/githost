// Mutes (events/mutes.ts; docs/api/push.md "Mutes"), in GitHub's shapes where GitHub has them.
// Each route is one call to the caller's Inbox DO: authorize + 1.
//
// - GET/PUT/DELETE /notifications/threads/:id/subscription: `ignored: true` mutes the subject.
// - GET/PUT/DELETE /repos/:o/:r/subscription: `ignored: true` mutes the repository. githost has
//   no repository-wide watching (it watches paths: /user/watches), so `subscribed` is false.
// - GET /user/mutes (ours): what's muted, newest first, paged with a total (x-total-count);
//   DELETE /user/mutes?kind=&target= unmutes. A principal keeps at most MAX_MUTES (1,000).

import { MAX_MUTES, type Mute } from "../events/mutes";
import { tokenScope } from "../auth/can";
import { inboxStub } from "../events/notify";
import { iso } from "./shapes";
import {
  ghBody,
  ghFail,
  ghJson,
  noContent,
  pageResponse,
  paging,
  routeRepo,
  type Route,
  type V3Ctx,
} from "./v3";

function login(c: V3Ctx): string {
  if (c.subject.type === "Anonymous" || c.subject.id === null)
    return ghFail(401, "Requires authentication");
  return c.subject.login;
}

/** A new mute past MAX_MUTES: refused, saying how to make room. */
const full = (): never =>
  ghFail(
    422,
    `at most ${MAX_MUTES} mutes: unmute one in Settings › Notifications first`,
  );

const threadId = (c: V3Ctx): number => {
  const n = Number(c.params.thread_id);
  return Number.isInteger(n) && n > 0 ? n : ghFail(404, "Not Found");
};

function ignoredOf(b: Record<string, unknown>): boolean {
  const v = b.ignored ?? false;
  return typeof v === "boolean" ? v : ghFail(422, "ignored must be a boolean");
}

function threadSub(c: V3Ctx, id: number, m: Mute | undefined) {
  const url = `${c.origin}/api/v3/notifications/threads/${id}`;
  return {
    subscribed: m === undefined,
    ignored: m !== undefined,
    reason: null,
    created_at: iso(m?.created_at),
    url: `${url}/subscription`,
    thread_url: url,
  };
}

function repoSub(c: V3Ctx, repo: string, m: Mute | undefined) {
  const url = `${c.origin}/api/v3/repos/${repo}`;
  return {
    subscribed: false,
    ignored: m !== undefined,
    reason: null,
    created_at: iso(m?.created_at),
    url: `${url}/subscription`,
    repository_url: url,
  };
}

const muteOut = (m: Mute) => ({
  kind: m.kind,
  target: m.target,
  repository: m.repo,
  label: m.label,
  created_at: iso(m.created_at),
});

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/notifications/threads/:thread_id/subscription",
    action: "user",
    handler: async (c) => {
      const id = threadId(c);
      const r = await inboxStub(c.env, login(c)).threadMute(id);
      return r !== undefined
        ? ghJson(threadSub(c, id, r.muted))
        : ghFail(404, "Not Found");
    },
  },
  {
    method: "PUT",
    pattern: "/notifications/threads/:thread_id/subscription",
    action: "user",
    handler: async (c) => {
      const id = threadId(c);
      const on = ignoredOf(await ghBody(c.req));
      const r = await inboxStub(c.env, login(c)).setThreadMute(id, on);
      if (r === "full") return full();
      return r !== undefined
        ? ghJson(threadSub(c, id, r.muted))
        : ghFail(404, "Not Found");
    },
  },
  {
    method: "DELETE",
    pattern: "/notifications/threads/:thread_id/subscription",
    action: "user",
    handler: async (c) => {
      const r = await inboxStub(c.env, login(c)).setThreadMute(
        threadId(c),
        false,
      );
      return r !== undefined ? noContent() : ghFail(404, "Not Found");
    },
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/subscription",
    action: "metadata:read",
    handler: async (c) => {
      const repo = routeRepo(c).full;
      const m = await inboxStub(c.env, login(c)).repoMute(repo);
      // GitHub answers 404 when there's no subscription; a mute is the only one githost keeps.
      return m !== undefined
        ? ghJson(repoSub(c, repo, m))
        : ghFail(404, "Not Found");
    },
  },
  {
    method: "PUT",
    pattern: "/repos/:owner/:repo/subscription",
    action: "metadata:read",
    handler: async (c) => {
      const repo = routeRepo(c).full;
      const on = ignoredOf(await ghBody(c.req));
      const m = await inboxStub(c.env, login(c)).setRepoMute(repo, on);
      if (m === "full") return full();
      return ghJson(repoSub(c, repo, m));
    },
  },
  {
    method: "DELETE",
    pattern: "/repos/:owner/:repo/subscription",
    action: "metadata:read",
    handler: async (c) => {
      await inboxStub(c.env, login(c)).setRepoMute(routeRepo(c).full, false);
      return noContent();
    },
  },
  {
    method: "GET",
    pattern: "/user/mutes",
    action: "user",
    handler: async (c) => {
      // A page (at most 100) and the total (x-total-count). A fine-grained token limited to some
      // repositories lists only their mutes, like every list: filtered in the Inbox DO's query.
      const p = paging(c.url);
      const scope = tokenScope(c.subject.token);
      const r = await inboxStub(c.env, login(c)).mutes(
        (p.page - 1) * p.perPage,
        p.perPage,
        scope,
      );
      const more = p.page * p.perPage < r.total;
      return pageResponse(c, p, r.mutes.map(muteOut), more, r.total);
    },
  },
  {
    method: "DELETE",
    pattern: "/user/mutes",
    action: "user",
    handler: async (c) => {
      const kind = c.url.searchParams.get("kind");
      const target = c.url.searchParams.get("target") ?? "";
      if (kind !== "thread" && kind !== "repo")
        return ghFail(422, "kind must be thread or repo");
      return (await inboxStub(c.env, login(c)).unmute(kind, target))
        ? noContent()
        : ghFail(404, "Not Found");
    },
  },
];
