// Whose words Home reads (lib/home/whose.ts): an issue shows only to someone who can read it, and the owners totaled are the ones read.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentsOwned,
  issuesReadable,
  ownersRead,
} from "../src/lib/home/whose.ts";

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

void test("the owners totaled are those whose words are read whole; the rest the person owns are named as past", () => {
  // Words read the person (1), then two of the orgs they own, 7 before 3, as their Tenant keeps them.
  const whole = (tenantId: number) => ({ tenantId, creatorId: null });
  assert.deepEqual(
    ownersRead({ ids: [1, 3, 5, 7], past: [9] }, [
      whole(1),
      whole(7),
      whole(3),
    ]),
    { ids: [1, 3, 7], past: [5, 9] },
  );
  // An org they only made agents at is read as theirs, and isn't totaled.
  assert.deepEqual(
    ownersRead({ ids: [1], past: [] }, [
      whole(1),
      { tenantId: 4, creatorId: 1 },
    ]),
    { ids: [1], past: [] },
  );
});

void test("an agent of an owner the person is counts as theirs, whether or not its words were read", () => {
  const ownerOf = (id: number) =>
    new Map([
      [11, "mara"],
      [12, "ines"],
      [13, "harbor"],
    ]).get(id);
  // 11 and 13 are theirs, 12 another owner's, 14 a person.
  assert.deepEqual(
    agentsOwned([11, 12, 13, 14], ownerOf, ["mara", "harbor"]),
    [11, 13],
  );
});
