// The list of routes and message types with no rows only shrinks (rows-declared.ts): a new one
// fails until it declares them, and one that declares them, or is gone, fails until its line is.
import { deepStrictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { undeclaredProblems, undeclaredRows } from "../src/rows-declared.ts";

const rows = { read: 5, written: 1 };
const policy = { kind: "must-not-be-lost", why: "w", cost: 1 } as const;
const CLASSES = {
  ADomain: {
    routes: [
      { method: "GET", path: "/held", rows },
      { method: "POST", path: "/bare" },
    ],
    policies: { "a/held": { ...policy, rows }, "a/bare": policy },
  },
  BDomain: { routes: [{ method: "GET", path: "/bare" }] },
};
const LISTED = [
  "ADomain POST /bare",
  "ADomain message a/bare",
  "BDomain GET /bare",
];

void describe("rows declared", () => {
  void it("names each route and message type with none", () => {
    deepStrictEqual(undeclaredRows(CLASSES), LISTED);
  });

  void it("agrees with a list of exactly those", () => {
    deepStrictEqual(undeclaredProblems(CLASSES, LISTED), []);
  });

  void it("fails one that isn't listed", () => {
    deepStrictEqual(undeclaredProblems(CLASSES, LISTED.slice(1)), [
      "ADomain POST /bare: declare its `rows` (the list takes no new lines)",
    ]);
  });

  void it("fails a line whose route declares its rows now, or is gone", () => {
    deepStrictEqual(
      undeclaredProblems(CLASSES, [
        ...LISTED,
        "ADomain GET /held",
        "ADomain GET /gone",
      ]),
      [
        "ADomain GET /held: declares its rows now, or is gone: delete its line",
        "ADomain GET /gone: declares its rows now, or is gone: delete its line",
      ],
    );
  });
});
