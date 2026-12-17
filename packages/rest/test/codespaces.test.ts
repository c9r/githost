import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  actOnCodespace,
  agentIdOf,
  codespaceMachines,
  codespaceName,
  getOwnCodespace,
  listOwnCodespaces,
  stateOf,
} from "../src/codespaces.ts";
import {
  AGENT,
  CODESPACE_NOW,
  ORIGIN,
  mona,
  stranger,
  total,
  world,
} from "./fakes.ts";

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

const NAME = codespaceName({ id: AGENT, owner: "mona", name: "helper" });

void describe("a codespace's name", () => {
  void it("is <owner>-<name>-<id base36>, lowercased, and gives its agent's id back", () => {
    assert.equal(NAME, "mona-helper-" + AGENT.toString(36));
    assert.equal(agentIdOf(NAME), AGENT);
    assert.equal(
      codespaceName({ id: AGENT, owner: "Mona", name: "My-Helper" }),
      "mona-my-helper-" + AGENT.toString(36),
    );
    // A person's id isn't an agent's, and words alone name nothing.
    assert.equal(agentIdOf("mona-helper-1"), undefined);
    assert.equal(agentIdOf("secrets"), undefined);
  });
});

void describe("a codespace's state", () => {
  const at = (state: string) =>
    ({ state, since: 0, session: null }) as Parameters<typeof stateOf>[0];
  void it("is GitHub's, from its agent's session and its container", () => {
    assert.equal(stateOf(at("running"), true, null, 0), "Available");
    assert.equal(stateOf(at("unheard"), true, null, 0), "Available");
    assert.equal(stateOf(at("starting"), null, null, 0), "Starting");
    assert.equal(stateOf(at("stopping"), null, null, 0), "ShuttingDown");
    assert.equal(stateOf(at("asleep"), true, null, 0), "Available");
    assert.equal(stateOf(at("asleep"), false, 1000, 2000), "Starting");
    assert.equal(stateOf(at("asleep"), false, 0, 3_600_000), "Shutdown");
    assert.equal(stateOf(at("asleep"), null, null, 0), "Shutdown");
    assert.equal(stateOf(at("none"), false, null, 0), "Shutdown");
  });
});

void describe("listOwnCodespaces", () => {
  void it("lists the person's agents' machines in GitHub's envelope, within its bound", async () => {
    const { deps, counts } = world(mona);
    const page = await listOwnCodespaces(deps, {}, null, CODESPACE_NOW);
    assert.equal(page.body.total_count, 1);
    assert.equal(page.next, null);
    const [c] = page.body.codespaces;
    assert.ok(c !== undefined);
    assert.equal(c.name, NAME);
    assert.equal(c.display_name, "Helper");
    assert.equal(c.owner.login, "mona/helper");
    assert.equal(c.owner.type, "Bot");
    assert.equal(c.billable_owner.login, "mona");
    assert.equal(c.repository?.full_name, "mona/kiosk");
    assert.equal(c.machine.name, "standard-2");
    // A list can't ask each container: an asleep agent's says Shutdown.
    assert.equal(c.state, "Shutdown");
    assert.equal(c.url, ORIGIN + "/api/v3/user/codespaces/" + NAME);
    assert.equal(c.start_url, c.url + "/start");
    assert.equal(c.web_url, ORIGIN + "/agents/mona/helper/machine");
    assert.ok(total(counts) <= BOUNDS.listOwnCodespaces);
  });

  void it("narrows to a repository, and has none for an agent", async () => {
    const { deps } = world(mona);
    const other = await listOwnCodespaces(
      deps,
      {},
      { owner: "hubber", name: "web" },
      CODESPACE_NOW,
    );
    assert.equal(other.body.total_count, 0);
    const agent = world({ accountId: AGENT, ownerId: mona.accountId });
    const none = await listOwnCodespaces(agent.deps, {}, null, CODESPACE_NOW);
    assert.deepEqual(none.body, { total_count: 0, codespaces: [] });
  });
});

void describe("one codespace", () => {
  void it("reads as its container stands, for its person only", async () => {
    const { deps, counts } = world(mona);
    const c = await getOwnCodespace(deps, NAME, CODESPACE_NOW);
    assert.equal(c.state, "Available");
    assert.ok(total(counts) <= BOUNDS.getOwnCodespace);
    await assert.rejects(
      getOwnCodespace(world(stranger).deps, NAME, CODESPACE_NOW),
      (e) => status(e) === 404,
    );
  });

  void it("is 404 by a name whose words aren't its agent's", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      getOwnCodespace(deps, "mona-other-" + AGENT.toString(36), CODESPACE_NOW),
      (e) => status(e) === 404,
    );
    await assert.rejects(
      actOnCodespace(
        deps,
        "mona-other-" + AGENT.toString(36),
        "start",
        CODESPACE_NOW,
      ),
      (e) => status(e) === 404,
    );
  });

  void it("starts and stops within its bound", async () => {
    const { deps, counts } = world(mona);
    const started = await actOnCodespace(deps, NAME, "start", CODESPACE_NOW);
    assert.equal(started.state, "Starting");
    // A goal in a repository the caller can't read shows none (rev-auth on #394).
    assert.equal(started.repository, null);
    assert.ok(total(counts) <= BOUNDS.actOnCodespace);
    const stopped = await actOnCodespace(
      world(mona).deps,
      NAME,
      "stop",
      CODESPACE_NOW,
    );
    assert.equal(stopped.state, "ShuttingDown");
    assert.equal(stopped.repository?.full_name, "mona/kiosk");
  });

  void it("answers the machine types", async () => {
    const { deps } = world(mona);
    const m = await codespaceMachines(deps, NAME, CODESPACE_NOW);
    assert.equal(m.total_count, 4);
    assert.deepEqual(
      m.machines.map((x) => x.name),
      ["standard-1", "standard-2", "standard-3", "standard-4"],
    );
  });
});
