// The code aspect's contract fixtures for auth's reads of a session's files (service scope:
// RepoService POST /code/:action; code.ts requireCodeRead). auth acts on its agent's own seal, so
// the agent's reach decides, and it reads by `blobs` only. The world (code.test.ts replays it):
// person's private `mona/program`, whose main is CODE_MAIN, with `.githost/config`,
// `roles/lead.md` and `CLAUDE.md`; and stranger's private `hubot/elsewhere`, outside the agent's
// reach. Its Tenant gives the agent no role of its own: it reads its owner's repositories.
import type { CodeBody, CodeRead } from "../../src/code/code.ts";
import type { Fixture } from "./fixture.ts";

/** The program's main. */
const CODE_MAIN = "2".repeat(40);

/** The program's files at CODE_MAIN, by path. */
const CODE_FILES: Readonly<Record<string, string>> = {
  ".githost/config": "roles: roles\ntranscripts: off\n",
  "roles/lead.md": "# Lead\n\nYou lead.\n",
  "CLAUDE.md": "# Program\n",
};

/** auth's session claim, on the agent's own seal. */
const onAgent = {
  kind: "service",
  iss: "auth",
  purpose: "session",
  for: null,
  on: "agent",
} as const;

const programFiles = {
  repo: { owner: "mona", name: "program" },
  params: {
    paths: [".githost/config", "roles/lead.md", "CLAUDE.md", "nope.md"],
  },
};

const CODE_FIXTURES = {
  authReadsASessionsFiles: {
    name: "auth reads a session's files at the program's tip, on its agent's seal",
    method: "POST",
    route: "/code/:action",
    path: "/code/blobs",
    object: null,
    caller: onAgent,
    body: programFiles,
    status: 200,
    answer: {
      ok: true,
      value: {
        ref: "refs/heads/main",
        commit: CODE_MAIN,
        files: [
          {
            path: ".githost/config",
            oid: "a".repeat(40),
            text: CODE_FILES[".githost/config"],
          },
          {
            path: "roles/lead.md",
            oid: "b".repeat(40),
            text: CODE_FILES["roles/lead.md"],
          },
          {
            path: "CLAUDE.md",
            oid: "c".repeat(40),
            text: CODE_FILES["CLAUDE.md"],
          },
          { path: "nope.md", oid: null },
        ],
      },
    },
    match: ["ok", "value"],
  } satisfies Fixture<CodeBody, CodeRead>,
  authReadsOutsideTheAgentsReach: {
    name: "auth reads a repository its agent can't: not found, as for the agent",
    method: "POST",
    route: "/code/:action",
    path: "/code/blobs",
    object: null,
    caller: onAgent,
    body: {
      repo: { owner: "hubot", name: "elsewhere" },
      params: { paths: [".githost/config"] },
    },
    status: 200,
    answer: { refused: "not-found", message: "Not Found" },
    match: ["refused"],
  } satisfies Fixture<CodeBody, CodeRead>,
  authAsksMoreThanFiles: {
    name: "auth's session claim reads files only: any other action is refused",
    method: "POST",
    route: "/code/:action",
    path: "/code/tree",
    object: null,
    caller: onAgent,
    body: { repo: { owner: "mona", name: "program" }, params: {} },
    status: 403,
    answer: {
      type: "service-refused",
      message: "auth reads a session's files (blobs) on its agent's own seal",
    },
    match: ["type"],
  } satisfies Fixture<CodeBody, CodeRead>,
  authActsForAnId: {
    name: "auth's session claim for an id, not on the agent's seal, is refused",
    method: "POST",
    route: "/code/:action",
    path: "/code/blobs",
    object: null,
    caller: { ...onAgent, for: "agent", on: undefined },
    body: programFiles,
    status: 403,
    answer: {
      type: "service-refused",
      message: "auth reads a session's files (blobs) on its agent's own seal",
    },
    match: ["type"],
  } satisfies Fixture<CodeBody, CodeRead>,
};

export { CODE_FILES, CODE_FIXTURES, CODE_MAIN };
