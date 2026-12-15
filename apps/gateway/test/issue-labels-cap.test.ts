// An issue or pull request carries at most MAX_ISSUE_LABELS labels (issues/store.ts labelIssue):
// a change that would pass it is refused whole, and every read of its labels is bounded by it.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_ISSUE_LABELS } from "../src/issues/store";

const ADMIN = { authorization: "Bearer test-admin" };

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
): Promise<{ status: number; json: unknown; link: string | null }> {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text !== "" ? (JSON.parse(text) as unknown) : null,
    link: res.headers.get("link"),
  };
}

const names = (from: number, k: number) =>
  Array.from({ length: k }, (_, i) => `l${String(from + i).padStart(3, "0")}`);

describe("labels per issue", () => {
  it("at most MAX_ISSUE_LABELS: a change past it is refused whole; reads page them all", async () => {
    const owner = await call("POST", "/api/users", { login: "ilc-owner" });
    expect(owner.status).toBe(201);
    const token =
      typeof owner.json === "object" &&
      owner.json !== null &&
      "token" in owner.json &&
      typeof owner.json.token === "string"
        ? owner.json.token
        : "";
    const auth = { authorization: `Bearer ${token}` };
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "ilc-owner", name: "svc" },
          auth,
        )
      ).status,
    ).toBe(201);
    const v3 = "/api/v3/repos/ilc-owner/svc";
    const made = await call(
      "POST",
      `${v3}/issues`,
      { title: "many labels" },
      auth,
    );
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ number: 1 });
    const path = `${v3}/issues/1/labels`;

    // Up to the cap: fine.
    const filled = await call(
      "POST",
      path,
      { labels: names(0, MAX_ISSUE_LABELS) },
      auth,
    );
    expect(filled.status).toBe(200);
    expect(filled.json).toHaveLength(MAX_ISSUE_LABELS);
    // One more, added or set: refused, and nothing changed.
    const more = await call(
      "POST",
      path,
      { labels: names(MAX_ISSUE_LABELS, 1) },
      auth,
    );
    expect(more.status).toBe(422);
    expect(JSON.stringify(more.json)).toContain(
      `at most ${MAX_ISSUE_LABELS} labels`,
    );
    const set = await call(
      "PUT",
      path,
      { labels: names(0, MAX_ISSUE_LABELS + 1) },
      auth,
    );
    expect(set.status).toBe(422);
    // Read back in pages of 100: all of them, and no next page.
    const read = await call("GET", `${path}?per_page=100`, undefined, auth);
    expect(read.json).toHaveLength(MAX_ISSUE_LABELS);
    expect(read.link ?? "").not.toContain('rel="next"');
    // Setting a list of the cap's size that swaps one label: fine.
    const swapped = await call(
      "PUT",
      path,
      { labels: [...names(1, MAX_ISSUE_LABELS - 1), "fresh"] },
      auth,
    );
    expect(swapped.status).toBe(200);
    expect(swapped.json).toHaveLength(MAX_ISSUE_LABELS);
  });
});
