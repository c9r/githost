// The webhooks of a repository's own settings, delivered to a receiver as GitHub sends them: `label`,
// `milestone`, `branch_protection_rule`, and `member` (who collaborates here, and as what).
import { receiver } from "./hookserver.ts";
import type { Delivery } from "./hookserver.ts";
import { num, obj } from "./types.ts";
import type { Helpers } from "./types.ts";

export async function run(t: Helpers) {
  const { bearer, call, check, eq, mk, ok, R } = t;
  const own = await mk("rh-own", "user");
  const pal = await mk("rh-pal", "user");
  const as = { auth: bearer(own) };
  const name = `hooked-${R}`;
  const V = `/api/v3/repos/${own.name}/${name}`;
  await ok("POST", "/api/v3/user/repos", {
    ...as,
    body: { name, private: true },
  });
  await ok("PUT", `${V}/contents/README.md`, {
    ...as,
    body: { message: "First", content: btoa("Hello\n") },
  });
  const hooks = await receiver("rh-secret");
  await ok("POST", `${V}/hooks`, {
    ...as,
    body: {
      name: "web",
      events: ["label", "milestone", "branch_protection_rule", "member"],
      config: { url: hooks.url, content_type: "json", secret: "rh-secret" },
    },
  });
  /** The one delivery of `event`'s `action`: signed, from this repository, by its owner. */
  const told = async (event: string, action: string) => {
    const d: Delivery = await hooks.next(
      (x) => x.event === event && x.payload?.action === action,
      `${event} ${action}`,
    );
    const body = obj(d.payload);
    eq(d.signature, hooks.sign(d.body), `${event} ${action}: signature`);
    eq(
      [obj(body["repository"])["full_name"], obj(body["sender"])["login"]],
      [`${own.name}/${name}`, own.name],
      `${event} ${action}: repository and sender`,
    );
    return body;
  };

  try {
    await check(
      "webhooks: a label made, renamed and deleted is told as GitHub's `label`",
      async () => {
        await ok("POST", `${V}/labels`, {
          ...as,
          body: { name: "slow", color: "ff0000" },
        });
        const made = await told("label", "created");
        eq(obj(made["label"])["name"], "slow", "created");
        await ok("PATCH", `${V}/labels/slow`, {
          ...as,
          body: { new_name: "sluggish" },
        });
        const edited = await told("label", "edited");
        eq(obj(edited["label"])["name"], "sluggish", "edited");
        eq(
          obj(obj(edited["changes"])["name"])["from"],
          "slow",
          "the name it had",
        );
        await ok("DELETE", `${V}/labels/sluggish`, as);
        const gone = await told("label", "deleted");
        eq(obj(gone["label"])["name"], "sluggish", "deleted");
      },
    );

    await check(
      "webhooks: a milestone made, closed and deleted is told as GitHub's `milestone`",
      async () => {
        const made = obj(
          await ok("POST", `${V}/milestones`, {
            ...as,
            body: { title: "One" },
          }),
        );
        const at = `${V}/milestones/${String(num(made["number"]))}`;
        eq(
          obj((await told("milestone", "created"))["milestone"])["title"],
          "One",
          "created",
        );
        await ok("PATCH", at, { ...as, body: { state: "closed" } });
        eq(
          obj((await told("milestone", "closed"))["milestone"])["state"],
          "closed",
          "closed",
        );
        await ok("DELETE", at, as);
        eq(
          obj((await told("milestone", "deleted"))["milestone"])["title"],
          "One",
          "deleted",
        );
      },
    );

    await check(
      "webhooks: a branch's rule made, changed and deleted is told as GitHub's `branch_protection_rule`",
      async () => {
        const rule = {
          required_status_checks: null,
          enforce_admins: false,
          required_pull_request_reviews: null,
          restrictions: null,
        };
        const at = `${V}/branches/main/protection`;
        await ok("PUT", at, { ...as, body: rule });
        const made = await told("branch_protection_rule", "created");
        eq(obj(made["rule"])["name"], "main", "created");
        await ok("PUT", at, { ...as, body: { ...rule, enforce_admins: true } });
        const edited = await told("branch_protection_rule", "edited");
        eq(obj(edited["rule"])["name"], "main", "edited");
        await ok("DELETE", at, as);
        const gone = await told("branch_protection_rule", "deleted");
        eq(obj(gone["rule"])["name"], "main", "deleted");
      },
    );

    await check(
      "webhooks: a collaborator is told as GitHub's `member` once they accept, when their role changes, and when they're removed",
      async () => {
        const at = `${V}/collaborators/${encodeURIComponent(pal.name)}`;
        const invited = await call("PUT", at, {
          ...as,
          body: { permission: "push" },
        });
        eq(invited.status, 201, "invited");
        // Accepting takes the person's session, not a token.
        await ok(
          "PATCH",
          `/api/v3/user/repository_invitations/${String(num(obj(invited.json)["id"]))}`,
          { auth: `Bearer ${String(pal.session)}` },
        );
        const d = await hooks.next(
          (x) => x.event === "member" && x.payload?.action === "added",
          "member added",
        );
        const added = obj(d.payload);
        eq(obj(added["member"])["login"], pal.name, "added");
        eq(
          added["changes"],
          { permission: { to: "write" }, role_name: { to: "write" } },
          "added: the role",
        );
        await ok("PUT", at, { ...as, body: { permission: "admin" } });
        const edited = await told("member", "edited");
        eq(obj(edited["member"])["login"], pal.name, "edited");
        eq(
          edited["changes"],
          {
            old_permission: { from: "write" },
            permission: { from: "write", to: "admin" },
          },
          "edited: the roles",
        );
        await ok("DELETE", at, as);
        const removed = await told("member", "removed");
        eq(obj(removed["member"])["login"], pal.name, "removed");
        eq(removed["changes"], undefined, "removed: nothing changed to");
        eq(
          hooks.got.filter((x) => x.event === "member").length,
          3,
          "each told once, and the invitation not at all",
        );
      },
    );
  } finally {
    await hooks.close();
  }
}
