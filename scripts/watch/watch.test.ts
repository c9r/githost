import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  type Change,
  type Config,
  type Fetch,
  type Result,
  Rest,
  lasted,
  marker,
  readMarker,
  run,
  signature,
  survey,
} from "./watch.ts";

const REPO = "githost/githost";

/** An instance answering every check as it would when serving, except the names in `failing`. */
function instance(failing: Set<string>, asked: string[] = []): Fetch {
  return async (url) => {
    asked.push(url);
    const path = new URL(url).pathname;
    const name =
      path === "/"
        ? "web"
        : path.endsWith("/meta")
          ? "meta"
          : path.endsWith("info/refs")
            ? "git"
            : "repo";
    if (failing.has(name))
      return { status: 503, text: async () => "Durable Objects free tier" };
    const body =
      name === "web"
        ? "<!DOCTYPE html><html></html>"
        : name === "meta"
          ? JSON.stringify({ githost_version: "abc" })
          : name === "repo"
            ? JSON.stringify({ full_name: REPO })
            : "001e# service=git-upload-pack\n0000";
    return { status: 200, text: async () => body };
  };
}

const quick = (fetchFn: Fetch) =>
  survey({
    fetch: fetchFn,
    base: "https://githost.ai",
    repo: REPO,
    tries: 3,
    retryMs: 0,
    timeoutMs: 1000,
    sleep: async () => {},
    now: () => 0,
  });

void describe("survey", () => {
  void it("passes an instance that serves", async () => {
    const r = await quick(instance(new Set()));
    assert.deepEqual(
      r.map((x) => [x.name, x.ok]),
      [
        ["web", true],
        ["meta", true],
        ["repo", true],
        ["git", true],
      ],
    );
  });

  void it("fails what fails on every try, and asks again only for that", async () => {
    const asked: string[] = [];
    const r = await quick(instance(new Set(["repo"]), asked));
    assert.equal(r.find((x) => x.name === "repo")?.detail, "HTTP 503");
    assert.equal(r.filter((x) => !x.ok).length, 1);
    assert.equal(asked.length, 4 + 2);
  });

  void it("forgives a check that passes on a later try", async () => {
    let n = 0;
    const flaky: Fetch = async (url, init) =>
      new URL(url).pathname === "/" && n++ === 0
        ? { status: 502, text: async () => "" }
        : instance(new Set())(url, init);
    assert.ok((await quick(flaky)).every((x) => x.ok));
  });

  void it("calls a refused connection a failure, not a crash", async () => {
    const r = await quick(async () => {
      throw new TypeError("fetch failed");
    });
    assert.ok(r.every((x) => !x.ok && x.detail === "TypeError: fetch failed"));
  });

  void it("doesn't take a 200 that isn't the thing (a parked domain, an error page) for serving", async () => {
    const r = await quick(async () => ({
      status: 200,
      text: async () => "ok",
    }));
    assert.ok(r.every((x) => !x.ok));
  });
});

void describe("markers and windows", () => {
  void it("round-trips when it began and where it was told", () => {
    assert.deepEqual(
      readMarker(`x\n${marker("2026-12-17T17:56:00.000Z", 12)}\n`),
      { since: "2026-12-17T17:56:00.000Z", notice: 12 },
    );
    assert.deepEqual(
      readMarker(marker("2026-12-17T17:56:00.000Z", undefined)),
      {
        since: "2026-12-17T17:56:00.000Z",
        notice: undefined,
      },
    );
    assert.deepEqual(readMarker(null), { since: undefined, notice: undefined });
  });

  void it("says how long", () => {
    assert.equal(
      lasted("2026-12-17T17:56:00Z", "2026-12-17T18:22:00Z"),
      "26 min",
    );
    assert.equal(
      lasted("2026-12-17T17:56:00Z", "2026-12-17T20:01:00Z"),
      "2 h 5 min",
    );
  });

  void it("signs as GitHub signs webhooks", async () => {
    const expected = `sha256=${createHmac("sha256", "s").update("{}").digest("hex")}`;
    assert.equal(await signature("s", "{}"), expected);
  });
});

interface Stored {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
  comments: string[];
}

/** GitHub's issues, as much of them as the watch uses. `down` makes it refuse everything, as an instance that's down. */
function issues(host: string) {
  const store: Stored[] = [];
  let down = false;
  // The watch calls fetch with a URL string and, when it sends one, a JSON string body.
  const fetchFn = (async (input: string, init?: RequestInit) => {
    if (down) return new Response("Durable Objects free tier", { status: 503 });
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const sent = init?.body;
    const body =
      typeof sent === "string"
        ? (JSON.parse(sent) as Record<string, unknown>)
        : {};
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), { status });
    const view = (i: Stored) => ({
      number: i.number,
      body: i.body,
      html_url: `https://${host}/x/issues/${String(i.number)}`,
    });
    const m =
      /\/repos\/[^/]+\/[^/]+\/(issues|labels)(?:\/(\d+))?(\/comments)?$/.exec(
        url.pathname,
      );
    if (m === null) return json(404, {});
    if (m[1] === "labels") return json(201, {});
    if (method === "GET") {
      const label = url.searchParams.get("labels") ?? "";
      return json(
        200,
        store
          .filter((i) => i.state === "open" && i.labels.includes(label))
          .map(view),
      );
    }
    if (method === "POST" && m[2] === undefined) {
      const i: Stored = {
        number: store.length + 1,
        title: String(body["title"]),
        body: String(body["body"]),
        labels: (body["labels"] as string[] | undefined) ?? [],
        state: "open",
        comments: [],
      };
      store.push(i);
      return json(201, view(i));
    }
    const i = store[Number(m[2]) - 1]!;
    if (m[3] !== undefined) i.comments.push(String(body["body"]));
    else Object.assign(i, body);
    return json(200, view(i));
  }) as typeof fetch;
  return { store, fetchFn, setDown: (v: boolean) => (down = v) };
}

function config(over: Partial<Config> = {}) {
  const gh = issues("github.com");
  const gk = issues("githost.ai");
  const changes: Change[] = [];
  const cfg: Config = {
    host: "https://githost.ai",
    base: "https://githost.ai",
    repo: REPO,
    drill: false,
    tries: 3,
    retryMs: 0,
    timeoutMs: 1000,
    runUrl: "https://github.com/c9r/githost/actions/runs/1",
    mirror: {
      rest: new Rest("https://api.github.com", "t", gh.fetchFn),
      repo: "c9r/githost",
    },
    instance: {
      rest: new Rest("https://githost.ai/api/v3", "t", gk.fetchFn),
      repo: "githost/program",
      mentions: ["githost/selfhost-lead"],
    },
    failOnOutage: false,
    hook: async (c) => {
      changes.push(c);
    },
    ...over,
  };
  return { cfg, gh, gk, changes };
}

const up: Result[] = ["web", "meta", "repo", "git"].map((name) => ({
  name: name as Result["name"],
  url: "u",
  ok: true,
  detail: "200 in 1 ms",
}));
const down: Result[] = up.map((r) => ({
  ...r,
  ok: r.name !== "repo" && r.ok,
  detail: r.name === "repo" ? "HTTP 503" : r.detail,
}));

void describe("run", () => {
  void it("does nothing while it serves", async () => {
    const { cfg, gh, changes } = config();
    const o = await run(cfg, up, "2026-12-17T17:50:00Z");
    assert.deepEqual(
      [o.state, o.fail, gh.store.length, changes.length],
      ["up", false, 0, 0],
    );
  });

  void it("opens one outage, keeps it open while down, and closes it with the window: on GitHub and, once it answers, on the instance", async () => {
    const { cfg, gh, gk, changes } = config();
    gk.setDown(true);
    const first = await run(cfg, down, "2026-12-17T17:56:00Z");
    assert.equal(first.state, "down");
    assert.equal(first.fail, false, "the owner isn't mailed by default");
    assert.equal(gh.store.length, 1);
    assert.deepEqual(gh.store[0]!.labels, ["outage"]);
    assert.equal(gk.store.length, 0, "the instance couldn't be told");

    await run(cfg, down, "2026-12-17T18:01:00Z");
    assert.equal(gh.store.length, 1, "one issue per outage");

    gk.setDown(false);
    const back = await run(cfg, up, "2026-12-17T18:22:00Z");
    assert.equal(back.state, "up");
    assert.equal(gh.store[0]!.state, "closed");
    assert.match(
      gh.store[0]!.comments[0]!,
      /from 2026-12-17T17:56:00Z to 2026-12-17T18:22:00Z \(about 26 min/,
    );
    assert.equal(gk.store.length, 1, "told on recovery");
    assert.equal(gk.store[0]!.state, "closed");
    assert.match(gk.store[0]!.body, /@githost\/selfhost-lead/);
    assert.match(gk.store[0]!.comments[0]!, /about 26 min/);
    assert.deepEqual(
      changes.map((c) => [c.state, c.since, c.until]),
      [
        ["down", "2026-12-17T17:56:00Z", null],
        ["up", "2026-12-17T17:56:00Z", "2026-12-17T18:22:00Z"],
      ],
    );
  });

  void it("tells the instance as soon as its API answers, mid-outage, and only once", async () => {
    const { cfg, gh, gk } = config();
    gk.setDown(true);
    await run(cfg, down, "2026-12-17T17:56:00Z");
    gk.setDown(false);
    await run(cfg, down, "2026-12-17T18:01:00Z");
    await run(cfg, down, "2026-12-17T18:06:00Z");
    assert.equal(gk.store.length, 1);
    assert.equal(readMarker(gh.store[0]!.body).notice, 1);
    await run(cfg, up, "2026-12-17T18:22:00Z");
    assert.equal(gk.store.length, 1);
    assert.equal(gk.store[0]!.state, "closed");
  });

  void it("fails the opening run only when asked to", async () => {
    const { cfg } = config({ failOnOutage: true });
    assert.equal((await run(cfg, down, "2026-12-17T17:56:00Z")).fail, true);
    assert.equal((await run(cfg, down, "2026-12-17T18:01:00Z")).fail, false);
  });

  void it("drills under its own label, and never fails the run", async () => {
    const { cfg, gh } = config({ drill: true, failOnOutage: true });
    const o = await run(cfg, down, "2026-12-17T19:00:00Z");
    assert.equal(o.fail, false);
    assert.deepEqual(gh.store[0]!.labels, ["outage-drill"]);
    assert.match(gh.store[0]!.title, /^\[drill\]/);
    assert.equal((await run(cfg, up, "2026-12-17T19:02:00Z")).state, "up");
    assert.equal(gh.store[0]!.state, "closed");
  });

  void it("goes on when a webhook fails", async () => {
    const { cfg, gh } = config({
      hook: async () => {
        throw new Error("HTTP 500");
      },
    });
    const o = await run(cfg, down, "2026-12-17T17:56:00Z");
    assert.ok(o.lines.some((l) => l.startsWith("webhook failed")));
    assert.equal(gh.store.length, 1);
  });
});
