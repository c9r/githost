import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  keyLinkHeader,
  keyPage,
  keyPaging,
  linkHeader,
  linkNext,
  PagingError,
  paging,
  perPage,
} from "../src/paging.ts";

const ORIGIN = "https://githost.test";
const u = (q: string) => new URL("http://inner/repos/o/r/issues" + q);

void describe("paging", () => {
  void it("reads page and per_page, capping per_page at 100", () => {
    assert.deepEqual(paging(u("")), { page: 1, perPage: 30 });
    assert.deepEqual(paging(u("?page=3&per_page=500")), {
      page: 3,
      perPage: 100,
    });
    assert.deepEqual(paging(u("?per_page="), 50), { page: 1, perPage: 50 });
  });

  void it("refuses what isn't a positive integer", () => {
    for (const q of ["?page=0", "?page=-1", "?page=1.5", "?per_page=x"])
      assert.throws(() => paging(u(q)), PagingError, q);
  });

  void it("links prev, next, last and first when the total is known", () => {
    const link = linkHeader(
      u("?state=open&page=2"),
      ORIGIN,
      { page: 2, perPage: 10 },
      false,
      45,
    );
    assert.equal(
      link,
      [
        '<https://githost.test/repos/o/r/issues?state=open&page=1&per_page=10>; rel="prev"',
        '<https://githost.test/repos/o/r/issues?state=open&page=3&per_page=10>; rel="next"',
        '<https://githost.test/repos/o/r/issues?state=open&page=5&per_page=10>; rel="last"',
        '<https://githost.test/repos/o/r/issues?state=open&page=1&per_page=10>; rel="first"',
      ].join(", "),
    );
  });

  void it("links next from `more` when the total isn't known, and nothing on a lone page", () => {
    assert.equal(
      linkHeader(u(""), ORIGIN, { page: 1, perPage: 30 }, true),
      '<https://githost.test/repos/o/r/issues?per_page=30&page=2>; rel="next"',
    );
    assert.equal(
      linkHeader(u(""), ORIGIN, { page: 1, perPage: 30 }, false),
      undefined,
    );
    assert.equal(
      linkHeader(u(""), ORIGIN, { page: 1, perPage: 30 }, true, 30),
      undefined,
    );
  });

  void it("pages a keyed list after a key, or by page's offset", () => {
    assert.deepEqual(keyPaging(u("?page=3&per_page=10")), {
      page: 3,
      perPage: 10,
      after: "",
      offset: 20,
    });
    assert.equal(keyPaging(u("?after=bob&page=3")).offset, 0);
    const p = keyPaging(u("?per_page=2"));
    assert.deepEqual(
      keyPage(["a", "b", "c"], p, (r) => r),
      { page: ["a", "b"], next: "b" },
    );
    assert.deepEqual(
      keyPage(["a", "b"], p, (r) => r),
      { page: ["a", "b"], next: undefined },
    );
    assert.equal(
      keyLinkHeader(
        u("?after=a&per_page=2&page=4"),
        ORIGIN,
        keyPaging(u("?after=a&per_page=2")),
        "c",
      ),
      '<https://githost.test/repos/o/r/issues?after=c&per_page=2>; rel="next", ' +
        '<https://githost.test/repos/o/r/issues?per_page=2>; rel="first"',
    );
  });

  void it("reads cursor lists' per_page leniently and links their next", () => {
    assert.equal(perPage(u("?per_page=0")), 30);
    assert.equal(perPage(u("?per_page=1000")), 100);
    assert.equal(
      linkNext(
        new URL("https://githost.test/notifications?all=1"),
        "cursor",
        "x",
      ),
      '<https://githost.test/notifications?all=1&cursor=x>; rel="next"',
    );
  });
});
