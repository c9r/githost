// Home's agents' words (lib/home/whose.ts): the issue they name shows only to someone who can read it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { issuesReadable } from "../src/lib/home/whose.ts";

void test("an issue in a repository the reader can't see goes, its name with it; the words stay", () => {
  const says = (repoId: number, repo: string) => ({
    agentId: repoId,
    said: { text: "On #12.", at: 1, issue: { repoId, repo, number: 12 } },
  });
  const silent = { agentId: 9, said: null };
  const out = issuesReadable<ReturnType<typeof says> | typeof silent>(
    [says(1, "harbor/host"), says(2, "harbor/secret"), silent],
    new Map([[1, "harbor/hosting"]]),
  );
  assert.deepEqual(out[0]?.said?.issue, {
    repoId: 1,
    repo: "harbor/hosting",
    number: 12,
  });
  assert.deepEqual(out[1]?.said, { text: "On #12.", at: 1, issue: null });
  assert.equal(out[2], silent);
  assert.doesNotMatch(JSON.stringify(out), /secret/);
});
