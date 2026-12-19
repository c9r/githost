// A held-back secret's use by an agent in githost's own container (MECHANISMS.md §9), in the rows
// world (rows-world.ts): what the key door asks when it has no answer cached. The engine's call is
// signed with the serve's own key, as the engine signs it, so it prices the use object by object.
import { keysIn } from "../../config/keys.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { field } from "./rows.ts";
import type { Action, Agent } from "./rows-world.ts";

interface Access {
  readonly base: string;
  /** The serve's keys.json. */
  readonly keys: string;
  /** The person, one of their repositories (`owner/name`), and their runner's id. */
  readonly me: Agent;
  readonly repo: string;
  readonly runner: string;
  readonly rest: (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ) => Promise<unknown>;
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
  /** Take the next start as the runner and say it's running: its session. */
  readonly takenUp: (name: string) => Promise<string>;
  /** The serve's last lines, for a refused use. */
  readonly log: () => string;
}

/** Make the agent, its start on githost and two held-back secrets; a use of each. */
export async function heldActions({
  base,
  keys,
  me,
  repo,
  runner,
  rest,
  tool,
  takenUp,
  log,
}: Access): Promise<readonly Action[]> {
  const repoId = Number(
    field(await rest("GET", `/api/v3/repos/${repo}`, me.token), "id"),
  );
  const personId = Number(
    field(await rest("GET", "/api/v3/user", me.token), "id"),
  );
  await rest("PUT", "/api/v3/user/claude-key", me.token, {
    key: "sk-ant-stand-in-rows",
  });
  const boxed = String(
    field(
      await rest("POST", "/api/v3/user/agents", me.token, {
        name: "boxed",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [repo],
          budget_usd: 10,
        },
      }),
      "login",
    ),
  );
  await rest(
    "PUT",
    `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(boxed)}`,
    me.token,
    { permission: "push" },
  );
  const boxedId = Number(
    field(
      await rest("GET", `/api/v3/users/${encodeURIComponent(boxed)}`, me.token),
      "id",
    ),
  );
  const goal = Number(
    field(
      await rest("POST", `/api/v3/repos/${repo}/issues`, me.token, {
        title: "g",
      }),
      "number",
    ),
  );
  const start = (on: string): Promise<unknown> =>
    tool(me, "start_agent", {
      agent: boxed,
      message: "work",
      runner: on,
      goal: { repo, number: goal },
      fresh: true,
    });
  // The start on githost gives the agent its container's runner, which the claim is judged by. The
  // serve runs no containers, so that session ends at once; one on the computer stays open, and the
  // use reads the same rows.
  await start("githost");
  let started: unknown;
  for (let tries = 0; started === undefined; tries++)
    try {
      started = await start(runner);
    } catch (e) {
      if (tries === 20) throw e;
      await new Promise((done) => setTimeout(done, 500));
    }
  await takenUp("boxed");
  const heldBack = { hosts: ["example.com"] };
  // Sealed to each level's public key, as gh seals it: GitHub's PUT takes nothing else.
  const sealed = async (at: string) => {
    const key = await rest("GET", at + "/public-key", me.token);
    const encrypted = sealValue("made-up", String(field(key, "key")));
    if (encrypted === undefined) throw new Error(at + ": no public key");
    return { encrypted_value: encrypted, key_id: field(key, "key_id") };
  };
  const ofRepo = `/api/v3/repos/${repo}/codespaces/secrets`;
  await rest("PUT", ofRepo + "/OF_REPO", me.token, {
    ...(await sealed(ofRepo)),
    held_back: heldBack,
  });
  await rest("PUT", "/api/v3/user/codespaces/secrets/OF_PERSON", me.token, {
    ...(await sealed("/api/v3/user/codespaces/secrets")),
    held_back: heldBack,
    agents: "all",
    selected_repository_ids: [repoId],
  });
  const ring = keysIn(keys).service.engine;
  if (ring === undefined)
    throw new Error("the serve's state has no engine key");
  const engineKey = await importSigningKey(ring, {
    iss: "engine",
    ring: "service",
  });

  /** What the key door asks on a miss, as the engine asks it (agent-githost.ts callAs): it may. */
  const use = async (secret: string): Promise<unknown> => {
    const now = Date.now();
    const claim = await signClaims(
      engineKey,
      {
        sub: { kind: "service", purpose: "container", for: boxedId },
        aud: ["auth"],
        exp: now + 60_000,
        rid: crypto.randomUUID(),
      },
      now,
    );
    const res = await fetch(base + "/api/runner/secrets/use", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + claim,
        "Content-Type": "application/json",
        "x-githost-owner": String(personId),
      },
      body: JSON.stringify({ secret }),
    });
    const answer: unknown = await res.json();
    if (field(answer, "may") !== true)
      throw new Error(
        `use ${secret}: ${JSON.stringify(answer).slice(0, 400)}; start_agent answered ${JSON.stringify(started)}; the serve's last lines:\n${log()}`,
      );
    return { may: true };
  };
  // MECHANISMS.md §9: a held-back secret's use reads at most 70 rows and writes none, across the
  // five objects it reaches.
  const rows = { read: 70, written: 0 };
  return [
    {
      name: "held-back secret's use, a repository's",
      act: () => use(`r${String(repoId)}:OF_REPO`),
      rows,
    },
    {
      name: "held-back secret's use, a person's",
      act: () => use(`a${String(personId)}:OF_PERSON`),
      rows,
    },
  ];
}
