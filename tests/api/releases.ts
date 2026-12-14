// Tags and releases (docs/api/releases.md, "Tags and releases"), GitHub v3 shapes under /api/v3.
// Called from run.ts with its helpers; real git makes the history.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.ts";
import type { Delivery } from "./hookserver.ts";
import { must } from "./types.ts";
import type { Helpers, Resp } from "./types.ts";

interface Tag {
  name: string;
  commit: { sha: string };
  tarball_url: string;
}
interface GitRef {
  ref: string;
  object: { type: string; sha: string };
}
interface GitTag {
  tag: string;
  sha: string;
  message: string;
  object: { sha: string; type: string };
  tagger: { name: string; date: string };
  verification: { verified: boolean };
}
interface Release {
  id: number;
  url: string;
  tag_name: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  author: { login: string; type: string };
  published_at: string | null;
  created_at: string;
  body_html?: string;
}
interface Asset {
  id: number;
  name: string;
  label: string;
  size: number;
  state: string;
  content_type: string;
  uploader: { login: string };
  browser_download_url: string;
  download_count: number;
}
/** A started multipart upload. */
interface Upload {
  id: number;
  state: string;
  part_size: number;
  parts: number;
  parts_url: string;
  complete_url: string;
}
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
}
interface ReleaseEvent {
  type: string;
  action: string;
  release?: { tag_name: string };
}
/** The body of a "release" webhook. */
interface ReleaseHook {
  action?: string;
  release: { id: number; name: string; tag_name: string; draft: boolean };
  repository: { full_name: string };
  sender: { login: string };
  changes: unknown;
}
interface HookDelivery {
  event: string;
  action: string;
}
interface TagRow {
  name: string;
  /** Its published release, or null. */
  release: { id: number; name: string } | null;
  committedAt: number;
  author: { name: string };
}
const hook = (d: Delivery) => d.payload as ReleaseHook | null;
/** A delivery of any event, which has the fields of its own event only: whatever it lacks is absent. */
const peek = (d: Delivery): Partial<ReleaseHook> | null => d.payload;

export async function run(t: Helpers) {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, git, tmp, mk, bearer, basic, remote, BASE, R } =
    t;
  const alice = await mk("rel-alice");
  const bob = await mk("rel-bob"); // writer scoped to refs/heads/bob/**
  const rita = await mk("rel-rita"); // reader
  const olga = await mk("rel-olga"); // outsider
  const repo = `rel-${R}`;
  await ok("POST", "/api/repos", {
    body: {
      name: repo,
      writers: [alice.name, { name: bob.name, refs: ["refs/heads/bob/**"] }],
      readers: [rita.name],
    },
  });
  const V = `/api/v3/repos/acceptance/${repo}`;
  const work = join(tmp, "rel");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  const c1 = await git(work, "rev-parse", "HEAD");
  await git(work, "tag", "v0.1");
  await git(work, "tag", "-a", "v0.2", "-m", "Second tag\n\nWith a body.");
  const tagOid = await git(work, "rev-parse", "v0.2");
  await git(work, "push", "-q", remote(repo, alice), "main", "v0.1", "v0.2");
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const cost = (r: Resp) => Number(r.headers.get("x-githost-subrequests"));

  await check(
    "v3 tags: names, peeled commit, urls; readers yes, outsiders 404",
    async () => {
      const r = await call<Tag[]>("GET", `${V}/tags`, as(rita));
      eq(r.status, 200, "status");
      eq(
        r.json.map((x) => [x.name, x.commit.sha]),
        [
          ["v0.2", c1],
          ["v0.1", c1],
        ],
        "tags",
      );
      const first = must(r.json[0], "first tag");
      expect(
        first.tarball_url.endsWith(`${V}/tarball/v0.2`),
        `tarball_url ${first.tarball_url}`,
      );
      expect(cost(r) <= 4, `tags cost ${cost(r)}`);
      eq((await call("GET", `${V}/tags`, as(olga))).status, 404, "outsider");
      const p = await call<Tag[]>("GET", `${V}/tags?per_page=1`, as(rita));
      eq(
        p.json.map((x) => x.name),
        ["v0.2"],
        "page 1",
      );
      expect(/rel="next"/.test(p.headers.get("link") ?? ""), "next link");
    },
  );

  await check("v3 git refs and annotated tag object", async () => {
    const refs = await ok<GitRef[]>("GET", `${V}/git/refs/tags`, as(rita));
    eq(
      refs.map((x) => [x.ref, x.object.type]),
      [
        ["refs/tags/v0.1", "commit"],
        ["refs/tags/v0.2", "tag"],
      ],
      "refs",
    );
    eq(
      must(refs[1], "second tag ref").object.sha,
      tagOid,
      "annotated ref points to the tag object",
    );
    const one = await ok<GitRef>("GET", `${V}/git/ref/tags/v0.2`, as(rita));
    eq(one.ref, "refs/tags/v0.2", "single ref");
    eq(
      (await call("GET", `${V}/git/ref/tags/nope`, as(rita))).status,
      404,
      "missing ref",
    );
    eq(
      (await ok<GitRef[]>("GET", `${V}/git/matching-refs/tags/v0.`, as(rita)))
        .length,
      2,
      "matching",
    );
    const tag = await ok<GitTag>("GET", `${V}/git/tags/${tagOid}`, as(rita));
    eq(
      [tag.tag, tag.sha, tag.object.sha, tag.object.type, tag.tagger.name],
      ["v0.2", tagOid, c1, "commit", "T"],
      "tag",
    );
    expect(
      tag.message.startsWith("Second tag\n\nWith a body."),
      `message ${JSON.stringify(tag.message)}`,
    );
    expect(/^\d{4}-\d\d-\d\dT/.test(tag.tagger.date), "ISO date");
    eq(tag.verification.verified, false, "unsigned");
    eq(
      (await call("GET", `${V}/git/tags/${c1}`, as(rita))).status,
      404,
      "a commit is not a tag",
    );
  });

  let rel: Release;
  await check(
    "create a release: tag made from target_commitish, attributed and logged",
    async () => {
      const r = await call<Release>("POST", `${V}/releases`, {
        ...as(alice),
        body: {
          tag_name: "v1.0",
          target_commitish: "main",
          name: "One",
          body: "notes",
        },
      });
      eq(r.status, 201, `status ${r.text}`);
      rel = r.json;
      eq(
        [
          rel.tag_name,
          rel.name,
          rel.body,
          rel.draft,
          rel.prerelease,
          rel.author.login,
          rel.author.type,
        ],
        ["v1.0", "One", "notes", false, false, alice.name, "Bot"],
        "release",
      );
      expect(
        rel.published_at !== null &&
          rel.published_at !== "" &&
          rel.created_at !== "",
        "times",
      );
      expect(r.headers.get("location") === rel.url, "location");
      expect(cost(r) <= 8, `create cost ${cost(r)}`);
      const tag = await ok<GitRef>("GET", `${V}/git/ref/tags/v1.0`, as(rita));
      eq(tag.object.sha, c1, "tag created at main");
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${repo}/log`);
      const last = must(log.at(-1), "log entry");
      eq(
        [last.agent, last.ref, last.old, last.new],
        [alice.name, "refs/tags/v1.0", "0".repeat(40), c1],
        "log",
      );
      // GitHub's `release` event, one per action, through the outbox to the index (poll: it lags).
      let ev!: { events: ReleaseEvent[] };
      for (
        let t = Date.now();
        Date.now() - t < 15_000;
        await new Promise((r) => setTimeout(r, 50))
      ) {
        ev = await ok<{ events: ReleaseEvent[] }>(
          "GET",
          `/api/events?repo=${repo}&types=release`,
          as(rita),
        );
        if (ev.events.length >= 3) break;
      }
      eq(
        ev.events.map((e) => [e.type, e.action, e.release?.tag_name]),
        [
          ["release", "created", "v1.0"],
          ["release", "published", "v1.0"],
          ["release", "released", "v1.0"],
        ],
        "events",
      );
    },
  );

  await check(
    "releases: refusals (reader, outsider, scoped writer's new tag, duplicate tag, bad target)",
    async () => {
      eq(
        (
          await call("POST", `${V}/releases`, {
            ...as(rita),
            body: { tag_name: "v9" },
          })
        ).status,
        403,
        "reader",
      );
      eq(
        (
          await call("POST", `${V}/releases`, {
            ...as(olga),
            body: { tag_name: "v9" },
          })
        ).status,
        404,
        "outsider",
      );
      const b = await call("POST", `${V}/releases`, {
        ...as(bob),
        body: { tag_name: "v9" },
      });
      eq(
        b.status,
        403,
        `scoped writer creating a tag outside scope: ${b.text}`,
      );
      const d = await call<{ errors?: { code: string }[] }>(
        "POST",
        `${V}/releases`,
        { ...as(alice), body: { tag_name: "v1.0" } },
      );
      eq(
        [d.status, d.json.errors?.[0]?.code],
        [422, "already_exists"],
        "duplicate",
      );
      const t = await call("POST", `${V}/releases`, {
        ...as(alice),
        body: { tag_name: "v9", target_commitish: "nope" },
      });
      eq(t.status, 422, "bad target");
      eq(
        (
          await call("POST", `${V}/releases`, {
            ...as(alice),
            body: { tag_name: "bad..tag" },
          })
        ).status,
        422,
        "bad tag name",
      );
      // A scoped writer may still release an existing tag.
      const e = await call("POST", `${V}/releases`, {
        ...as(bob),
        body: { tag_name: "v0.1", name: "old" },
      });
      eq(e.status, 201, `release of an existing tag: ${e.text}`);
    },
  );

  // A webhook subscribed to `release` (the administrator makes it: hooks need repository admin).
  const hooks = await receiver("rel-secret");
  const hk = await ok<{ id: number }>("POST", `${V}/hooks`, {
    body: {
      name: "web",
      events: ["release"],
      config: { url: hooks.url, content_type: "json", secret: "rel-secret" },
    },
  });

  await check(
    "drafts, prereleases, latest, by tag, publish creates the tag",
    async () => {
      const draft = await ok<Release>("POST", `${V}/releases`, {
        ...as(alice),
        body: { tag_name: "v2.0", draft: true },
      });
      eq([draft.draft, draft.published_at], [true, null], "draft");
      eq(
        (await call("GET", `${V}/git/ref/tags/v2.0`, as(rita))).status,
        404,
        "no tag for a draft",
      );
      await ok("POST", `${V}/releases`, {
        ...as(alice),
        body: { tag_name: "v1.1-rc", prerelease: true },
      });
      const seen = (await ok<Release[]>("GET", `${V}/releases`, as(rita))).map(
        (r) => r.tag_name,
      );
      expect(
        !seen.includes("v2.0") && seen.includes("v1.1-rc"),
        `reader sees ${seen.join(",")}`,
      );
      expect(
        (await ok<Release[]>("GET", `${V}/releases`, as(alice))).some(
          (r) => r.tag_name === "v2.0",
        ),
        "writer sees the draft",
      );
      eq(
        (await call("GET", `${V}/releases/${draft.id}`, as(rita))).status,
        404,
        "reader can't get the draft",
      );
      eq(
        (await ok<Release>("GET", `${V}/releases/latest`, as(rita))).tag_name,
        "v0.1",
        "latest (newest full release)",
      );
      eq(
        (await ok<Release>("GET", `${V}/releases/tags/v1.0`, as(rita))).id,
        rel.id,
        "by tag",
      );
      const pub = await ok<Release>("PATCH", `${V}/releases/${draft.id}`, {
        ...as(alice),
        body: { draft: false, name: "Two" },
      });
      eq(
        [pub.draft, pub.name, pub.published_at !== null],
        [false, "Two", true],
        "published",
      );
      eq(
        (await ok<GitRef>("GET", `${V}/git/ref/tags/v2.0`, as(rita))).object
          .sha,
        c1,
        "publishing made the tag",
      );
      eq(
        (await ok<Release>("GET", `${V}/releases/latest`, as(rita))).tag_name,
        "v2.0",
        "latest after publish",
      );
      // Publishing a draft delivers `release` published (and released) to the webhook, signed.
      const d = await hooks.next(
        (g) =>
          g.event === "release" &&
          peek(g)?.action === "published" &&
          peek(g)?.release?.tag_name === "v2.0",
        "release published",
      );
      eq(
        [
          d.signature,
          hook(d)!.release.name,
          hook(d)!.release.draft,
          hook(d)!.repository.full_name,
          hook(d)!.sender.login,
        ],
        [hooks.sign(d.body), "Two", false, `acceptance/${repo}`, alice.name],
        "published delivery",
      );
      const e = await hooks.next(
        (g) =>
          peek(g)?.action === "edited" && peek(g)?.release?.tag_name === "v2.0",
        "release edited",
      );
      eq(hook(e)!.changes, { name: { from: null } }, "edited changes");
      await hooks.next(
        (g) =>
          peek(g)?.action === "released" &&
          peek(g)?.release?.tag_name === "v2.0",
        "release released",
      );
      // A draft is nobody's business: creating one delivers `created` only (no published).
      expect(
        !hooks.got.some(
          (g) =>
            peek(g)?.action === "published" &&
            peek(g)?.release?.tag_name === "v2.0" &&
            peek(g)?.release?.draft === true,
        ),
        "no published draft",
      );
      eq(
        (
          await call("PATCH", `${V}/releases/${draft.id}`, {
            ...as(rita),
            body: { name: "x" },
          })
        ).status,
        403,
        "reader patch",
      );
    },
  );

  let asset: Asset;
  await check(
    "assets: upload (one put), list, download (API and browser URL), counts, refusals",
    async () => {
      const r = await call<Asset>(
        "POST",
        `${V}/releases/${rel.id}/assets?name=hello%20world.txt&label=Greeting`,
        {
          ...as(alice),
          headers: { "content-type": "text/plain" },
          raw: "hello world\n",
        },
      );
      eq(r.status, 201, `upload ${r.text}`);
      asset = r.json;
      eq(
        [
          asset.name,
          asset.label,
          asset.size,
          asset.state,
          asset.content_type,
          asset.uploader.login,
        ],
        [
          "hello.world.txt",
          "Greeting",
          12,
          "uploaded",
          "text/plain",
          alice.name,
        ],
        "asset",
      );
      expect(cost(r) <= 6, `upload cost ${cost(r)}`);
      const dup = await call(
        "POST",
        `${V}/releases/${rel.id}/assets?name=hello.world.txt`,
        { ...as(alice), raw: "x" },
      );
      eq(dup.status, 422, "duplicate name");
      eq(
        (
          await call("POST", `${V}/releases/${rel.id}/assets?name=r.txt`, {
            ...as(rita),
            raw: "x",
          })
        ).status,
        403,
        "reader upload",
      );
      eq(
        (
          await ok<Asset[]>("GET", `${V}/releases/${rel.id}/assets`, as(rita))
        ).map((a) => a.id),
        [asset.id],
        "list",
      );
      const dl = await fetch(BASE + `${V}/releases/assets/${asset.id}`, {
        headers: {
          authorization: bearer(rita),
          accept: "application/octet-stream",
        },
      });
      eq([dl.status, await dl.text()], [200, "hello world\n"], "API download");
      expect(
        Number(dl.headers.get("x-githost-subrequests")) <= 5,
        "download cost",
      );
      const br = await fetch(asset.browser_download_url, {
        headers: { authorization: basic(rita) },
      });
      eq(
        [
          br.status,
          await br.text(),
          br.headers.get("content-type"),
          br.headers.get("x-content-type-options"),
        ],
        [200, "hello world\n", "text/plain", "nosniff"],
        "browser download, its type the uploader's and never sniffed",
      );
      eq(
        (
          await fetch(asset.browser_download_url, {
            headers: { authorization: basic(olga) },
          })
        ).status,
        404,
        "outsider download",
      );
      eq(
        (await fetch(asset.browser_download_url)).status,
        401,
        "anonymous download",
      );
      eq(
        (await ok<Asset>("GET", `${V}/releases/assets/${asset.id}`, as(rita)))
          .download_count,
        2,
        "download count",
      );
      const p = await ok<Asset>("PATCH", `${V}/releases/assets/${asset.id}`, {
        ...as(alice),
        body: { label: "Hi" },
      });
      eq(p.label, "Hi", "patched label");
    },
  );

  await check(
    "assets: multipart upload over one part, streamed back intact",
    async () => {
      // 5 MiB parts (R2's minimum) keep the test quick; the default is 64 MiB.
      const PART = 5 << 20;
      const big = Buffer.alloc(2 * PART + 4321);
      for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i);
      const want = createHash("sha256").update(big).digest("hex");
      const s = await ok<Upload>(
        "POST",
        `${V}/releases/${rel.id}/assets/uploads?name=big.bin&size=${big.length}&part_size=${PART}`,
        {
          ...as(alice),
          headers: { "content-type": "application/octet-stream" },
        },
      );
      eq([s.state, s.part_size, s.parts], ["starter", PART, 3], "started");
      const parts: unknown[] = [];
      for (let n = 1; n <= s.parts; n++) {
        const chunk = big.subarray((n - 1) * PART, n * PART);
        const r = await call(
          "PUT",
          s.parts_url.replace("{part_number}", String(n)).replace(BASE, ""),
          { ...as(alice), raw: chunk },
        );
        eq(r.status, 200, `part ${n}: ${r.text}`);
        expect(cost(r) <= 5, `part cost ${cost(r)}`);
        parts.push(r.json);
      }
      // Not downloadable until complete.
      eq(
        (
          await fetch(BASE + `${V}/releases/assets/${s.id}`, {
            headers: {
              authorization: bearer(alice),
              accept: "application/octet-stream",
            },
          })
        ).status,
        404,
        "starter",
      );
      const done = await ok<Asset>("POST", s.complete_url.replace(BASE, ""), {
        ...as(alice),
        body: { parts },
      });
      eq([done.state, done.size], ["uploaded", big.length], "completed");
      const dl = await fetch(BASE + `${V}/releases/assets/${s.id}`, {
        headers: {
          authorization: bearer(rita),
          accept: "application/octet-stream",
        },
      });
      const got = createHash("sha256")
        .update(Buffer.from(await dl.arrayBuffer()))
        .digest("hex");
      eq(got, want, "sha256 of the download");
    },
  );

  await check("delete an asset, then the release (its tag stays)", async () => {
    eq(
      (await call("DELETE", `${V}/releases/assets/${asset.id}`, as(rita)))
        .status,
      403,
      "reader delete",
    );
    eq(
      (await call("DELETE", `${V}/releases/assets/${asset.id}`, as(alice)))
        .status,
      204,
      "delete asset",
    );
    eq(
      (
        await fetch(asset.browser_download_url, {
          headers: { authorization: basic(rita) },
        })
      ).status,
      404,
      "gone",
    );
    eq(
      (await call("DELETE", `${V}/releases/${rel.id}`, as(alice))).status,
      204,
      "delete release",
    );
    eq(
      (await call("GET", `${V}/releases/${rel.id}`, as(alice))).status,
      404,
      "release gone",
    );
    eq(
      (await ok<GitRef>("GET", `${V}/git/ref/tags/v1.0`, as(rita))).object.sha,
      c1,
      "tag kept",
    );
    const d = await hooks.next(
      (g) => peek(g)?.action === "deleted" && peek(g)?.release?.id === rel.id,
      "release deleted",
    );
    eq(
      [hook(d)!.release.tag_name, hook(d)!.sender.login],
      ["v1.0", alice.name],
      "deleted delivery",
    );
    // The receiver has the POST before the sender logs the delivery: poll the log (≤ 10 s).
    let log: HookDelivery[] = [];
    for (
      const t0 = Date.now();
      Date.now() - t0 < 10_000;
      await new Promise((r) => setTimeout(r, 200))
    ) {
      log = await ok<HookDelivery[]>("GET", `${V}/hooks/${hk.id}/deliveries`);
      if (log.some((x) => x.event === "release" && x.action === "deleted"))
        break;
    }
    expect(
      log.some((x) => x.event === "release" && x.action === "deleted"),
      `delivery log: ${JSON.stringify(log.slice(0, 3))}`,
    );
  });
  await check(
    "html+json: body_html rendered and sanitized; drafts by tag for writers only; the Tags page route",
    async () => {
      const HTML = { accept: "application/vnd.github.html+json" };
      const pub = await ok<Release>("POST", `${V}/releases`, {
        ...as(alice),
        body: {
          tag_name: "v3.0",
          name: "Three",
          body: "## New\n\n- **fast** <script>alert(1)</script>[x](javascript:alert(1))\n",
        },
      });
      const r = await call<Release>("GET", `${V}/releases/tags/v3.0`, {
        ...as(rita),
        headers: HTML,
      });
      eq(r.status, 200, "by tag");
      expect(
        r.json.body_html!.includes('<h2 id="user-content-new">New</h2>') &&
          r.json.body_html!.includes("<strong>fast</strong>"),
        `rendered: ${r.json.body_html}`,
      );
      expect(
        !/<script|javascript:/.test(r.json.body_html!),
        `sanitized: ${r.json.body_html}`,
      );
      expect(cost(r) <= 7, `html by tag cost ${cost(r)}`);
      eq(
        (await call<Release>("GET", `${V}/releases/tags/v3.0`, as(rita))).json
          .body_html,
        undefined,
        "no body_html without html+json",
      );
      // Autolinks: a commit id that exists, a foreign reference (unchecked), a number and a login
      // that don't exist (text), at most 7 subrequests.
      await ok("POST", `${V}/releases`, {
        ...as(alice),
        body: {
          tag_name: "v3.1",
          body: `Built from ${c1.slice(0, 10)}; see other/repo#3, #9999, @${alice.name} and @no-such-login-xyz.`,
        },
      });
      const al = await call<Release>("GET", `${V}/releases/tags/v3.1`, {
        ...as(rita),
        headers: HTML,
      });
      const h = al.json.body_html!;
      expect(
        h.includes(
          `/acceptance/${repo}/commit/${c1}" class="commit-link" rel="nofollow ugc noopener"><code>${c1.slice(0, 7)}</code></a>`,
        ),
        `commit link: ${h}`,
      );
      expect(
        h.includes(
          `/other/repo/issues/3" class="issue-link" rel="nofollow ugc noopener">other/repo#3</a>`,
        ),
        `foreign link: ${h}`,
      );
      expect(
        !h.includes("#9999</a>") && !h.includes("no-such-login-xyz</a>"),
        `unknown stay text: ${h}`,
      );
      expect(
        h.includes(
          `/${alice.name}" class="user-mention" rel="nofollow ugc noopener">@${alice.name}</a>`,
        ),
        `mention: ${h}`,
      );
      expect(cost(al) <= 7, `autolinked read cost ${cost(al)}`);
      const list = await call<Release[]>("GET", `${V}/releases?per_page=100`, {
        ...as(rita),
        headers: HTML,
      });
      expect(
        list.json.every((x) => typeof x.body_html === "string"),
        "every listed release has body_html",
      );
      expect(cost(list) <= 7, `html list cost ${cost(list)}`);
      await ok("POST", `${V}/releases`, {
        ...as(alice),
        body: { tag_name: "v4.0-draft", name: "Four", draft: true },
      });
      eq(
        (await call("GET", `${V}/releases/tags/v4.0-draft`, as(alice))).status,
        200,
        "writer finds a draft by tag",
      );
      eq(
        (await call("GET", `${V}/releases/tags/v4.0-draft`, as(rita))).status,
        404,
        "reader doesn't",
      );
      await git(work, "tag", "v-bare");
      await git(work, "push", "-q", remote(repo, alice), "v-bare");
      // GET /api/repos/:repo/tags: newest commit first, with dates and published releases.
      const t = await call<{ tags: TagRow[] }>(
        "GET",
        `/api/repos/${repo}/tags?per_page=100`,
        as(rita),
      );
      eq(t.status, 200, "tags route");
      expect(cost(t) <= 6, `tags route cost ${cost(t)}`);
      const v3 = t.json.tags.find((x) => x.name === "v3.0");
      eq(
        [v3?.release?.id, v3?.release?.name],
        [pub.id, "Three"],
        "v3.0 with its release",
      );
      // Each tag's release is its published release, or null.
      const published = new Map(
        list.json
          .filter((x) => !x.draft)
          .map((x): [string, number] => [x.tag_name, x.id]),
      );
      eq(
        t.json.tags.map((x) => [x.name, x.release?.id ?? null]),
        t.json.tags.map((x) => [x.name, published.get(x.name) ?? null]),
        "releases by tag",
      );
      eq(
        t.json.tags.find((x) => x.name === "v-bare")?.release,
        null,
        "a pushed tag without a release",
      );
      expect(
        t.json.tags.every(
          (x) => typeof x.committedAt === "number" && x.author.name !== "",
        ),
        "dates and authors",
      );
      eq(
        t.json.tags.find((x) => x.name === "v4.0-draft"),
        undefined,
        "a draft's tag doesn't exist yet",
      );
      eq(
        (await call("GET", `/api/repos/${repo}/tags`, as(olga))).status,
        404,
        "outsider",
      );
    },
  );
  await hooks.close();
}
