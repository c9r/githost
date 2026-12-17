// errorText (src/http-error.ts): whatever was thrown, as one line a log keeps whole.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorText, HttpError } from "../src/http-error.ts";

void describe("errorText", () => {
  void it("names an error's kind and message, and its causes", () => {
    const inner = new TypeError("bad binding");
    assert.equal(
      errorText(new Error("issue #349's update failed", { cause: inner })),
      "Error: issue #349's update failed; cause: TypeError: bad binding",
    );
  });

  void it("says an empty message is empty, and an HttpError's status and type", () => {
    assert.equal(errorText(new Error("")), "Error: (no message)");
    assert.equal(
      errorText(
        new HttpError({ status: 500, type: "decision-lost", message: "" }),
      ),
      "HttpError 500 decision-lost: (no message)",
    );
  });

  void it("says a thrown value that isn't an Error, whatever it is", () => {
    assert.equal(errorText({ code: 7 }), '(a object, not an Error) {"code":7}');
    assert.equal(errorText("lost"), "(a string, not an Error) lost");
    assert.equal(errorText(undefined), "(a undefined, not an Error) undefined");
  });
});
