// A session's guide: what an agent is told it is, read at its start from its program's repository and
// pinned to that commit (docs/api/runners.md "Roles"; adapted from the gateway's runners/guide.ts).
// The role's file (`roles:` in .githost/config, `roles` without one, then `<role>.md`), then
// githost's own section (record-guide-platform.ts), then the program's AGENTS.md with its `@path`
// imports read in place, one level deep. A harness loads its agent file from the session's folder and
// its parents, and a runner starts a session in the agent's folder, so the program's never loads on
// its own: the guide carries it, and survives compaction the same way. A program with no AGENTS.md
// yet has its CLAUDE.md read instead, the name githost used before AGENTS.md (githost/program's,
// until its charter moves, program#395); one with both reads AGENTS.md alone, so a CLAUDE.md that
// only says `@AGENTS.md` isn't read twice.
//
// auth asks as it starts a session or recasts one, on the starter's own seal: can() says whether
// they read the repository, so a role names no more than its starter could read themselves.
//
// With it, the program's kit (runner-queue.ts JobKit): `.githost/settings.json` and `.githost/mcp.json`,
// in Claude Code's formats, which the runner lays under githost's own settings and server. One that
// doesn't parse refuses the start, as a config that doesn't parse does: an agent started without the
// servers its program means it to have would fail later and say less.
//
// Subrequests: can() 1, the engine's blobs 2 (the role, AGENTS.md, CLAUDE.md and the kit, then the
// imports). 3.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodeActions } from "@githost/engine/contract";
import {
  EFFORT_SAID,
  MODEL_SAID,
  isEffortName,
  isModelName,
  type ModelChoice,
} from "@githost/lib/agent-model";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_KIT, type JobKit } from "../runner-queue/runner-queue.ts";
import { PLATFORM_GUIDE } from "./record-guide-platform.ts";
import * as RecordText from "./record-text.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

/** A guide's most bytes (UTF-8). */
const GUIDE_MAX = 64 * 1024;
/** Most imports of the program's agent file read. */
const MAX_IMPORTS = 4;
/** The program's agent file, and the name it had before AGENTS.md, read only without one. */
const AGENTS = "AGENTS.md" as const;
const CLAUDE = "CLAUDE.md" as const;
/** The roles folder without `roles:` in the config. */
const ROLES = "roles";

/** A role's name: a file name in the roles folder, without `.md`. */
const ROLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The kit's files. */
const SETTINGS = ".githost/settings.json";
const MCP = ".githost/mcp.json";
/** An MCP server's name, as Claude Code's tools are named after it (`mcp__<name>__<tool>`). */
const SERVER = /^[A-Za-z0-9_-]{1,64}$/;

/** A line that's one `@path` import, as Claude Code reads it. */
const IMPORT = /^\s*@([^\s`]+)\s*$/;

const fail = (status: number, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });

/** The path a line imports, relative to the root; undefined for any other line, or a path outside it. */
function importOf(line: string): string | undefined {
  const path = IMPORT.exec(line)?.[1]?.replace(/^\.\//, "");
  return path === undefined ||
    path.startsWith("/") ||
    path.startsWith("~") ||
    path.split("/").includes("..")
    ? undefined
    : path;
}

/**
 * `md`'s lines, each with the path it imports: none inside a fence, only the first MAX_IMPORTS, and
 * each once, where it's first named. A repeat stays the line it is: read in place every time, one
 * large file named on thousands of lines would outgrow the object's memory before the cut.
 */
function importLines(
  md: string,
): readonly { readonly line: string; readonly path: string | undefined }[] {
  const taken = new Set<string>();
  let fenced = false;
  return md.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const path = fenced ? undefined : importOf(line);
    if (path === undefined) return { line, path };
    if (taken.has(path) || taken.size >= MAX_IMPORTS)
      return { line, path: undefined };
    taken.add(path);
    return { line, path };
  });
}

/** One of the program's agent files at the top, its lines with their imports found. */
type AgentFile = {
  readonly name: typeof AGENTS | typeof CLAUDE;
  readonly lines: ReturnType<typeof importLines>;
};

/** The agent files there are: AGENTS.md, then a CLAUDE.md beside it. */
function agentFiles(
  agents: string | null,
  claude: string | null,
): readonly AgentFile[] {
  return [
    ...(agents === null ? [] : [{ name: AGENTS, lines: importLines(agents) }]),
    ...(claude === null ? [] : [{ name: CLAUDE, lines: importLines(claude) }]),
  ];
}

/** The paths `tops` import, once each and at most MAX_IMPORTS, not the agent files themselves. */
function importsOf(tops: readonly AgentFile[]): readonly string[] {
  const named = new Set<string>([AGENTS, CLAUDE]);
  const paths = tops.flatMap((t) =>
    t.lines.flatMap((l) =>
      l.path === undefined || named.has(l.path) ? [] : [l.path],
    ),
  );
  return [...new Set(paths)].slice(0, MAX_IMPORTS);
}

/**
 * The program's text from its agent files, each import read in place from `read`. A CLAUDE.md that
 * imports AGENTS.md reads as Claude Code reads it, AGENTS.md in its place; one that doesn't, with
 * content of its own (someone else's), comes after AGENTS.md rather than being lost.
 */
function programOf(
  tops: readonly AgentFile[],
  read: ReadonlyMap<string, string | null>,
): string | null {
  /** `t` with each import read in place: from `read`, or the other agent file's text in `own`. */
  const expand = (t: AgentFile, own: ReadonlyMap<string, string>): string =>
    t.lines
      .map(({ line, path }) => {
        const text =
          path === undefined ? undefined : (own.get(path) ?? read.get(path));
        return text?.trimEnd() ?? line;
      })
      .join("\n");
  const none = new Map<string, string>();
  const agentsFile = tops.find((t) => t.name === AGENTS);
  const claudeFile = tops.find((t) => t.name === CLAUDE);
  const imports = (t: AgentFile, name: string): boolean =>
    t.lines.some((l) => l.path === name);
  if (claudeFile === undefined)
    return agentsFile === undefined ? null : expand(agentsFile, none);
  if (agentsFile === undefined) return expand(claudeFile, none);
  // One imports the other: read in its place, once.
  if (imports(claudeFile, AGENTS))
    return expand(claudeFile, new Map([[AGENTS, expand(agentsFile, none)]]));
  if (imports(agentsFile, CLAUDE))
    return expand(agentsFile, new Map([[CLAUDE, expand(claudeFile, none)]]));
  return expand(agentsFile, none).trimEnd() + "\n\n" + expand(claudeFile, none);
}

const isRecord = (v: unknown): v is { readonly [key: string]: unknown } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A kit file's JSON object; a 422 naming the file when it isn't one. */
function objectIn(
  path: string,
  text: string,
): { readonly [key: string]: unknown } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw fail(
      422,
      "no-role",
      path +
        " isn't JSON: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  if (!isRecord(value)) throw fail(422, "no-role", path + " is a JSON object");
  return value;
}

/**
 * The program's kit from its files' texts (null: no file), or null when it has neither. Its servers
 * are objects under names Claude Code takes; `githost` is githost's own. Pure.
 */
function kitOf(settings: string | null, mcp: string | null): JobKit | null {
  if (settings === null && mcp === null) return null;
  const kit: {
    settings?: { readonly [key: string]: unknown };
    mcpServers?: { readonly [name: string]: unknown };
  } = {};
  if (settings !== null) kit.settings = objectIn(SETTINGS, settings);
  if (mcp !== null) {
    const servers = objectIn(MCP, mcp).mcpServers ?? {};
    if (!isRecord(servers))
      throw fail(
        422,
        "no-role",
        MCP + ": mcpServers is an object of servers by name",
      );
    for (const [name, server] of Object.entries(servers)) {
      if (!SERVER.test(name) || name === "githost")
        throw fail(
          422,
          "no-role",
          MCP +
            ": " +
            JSON.stringify(name) +
            " isn't a server's name a program can give (letters, digits, - and _; not githost)",
        );
      if (!isRecord(server))
        throw fail(422, "no-role", MCP + ": " + name + " is an object");
    }
    kit.mcpServers = servers;
  }
  if (new TextEncoder().encode(JSON.stringify(kit)).length > MAX_KIT)
    throw fail(
      422,
      "no-role",
      SETTINGS +
        " and " +
        MCP +
        " are at most " +
        String(MAX_KIT / 1024) +
        " KB together",
    );
  return kit;
}

/**
 * A role's file as its agents read it, without its front matter, and the `model` and `effort` named
 * there for them, as Claude Code's own agent files name theirs. One that isn't a harness's word
 * refuses the start, naming the file. Pure.
 */
function roleOf(
  path: string,
  file: string,
): { readonly text: string; readonly runsOn: ModelChoice } {
  const { front, body } = RecordText.frontMatter(file);
  const named = (
    key: "model" | "effort",
    is: (v: unknown) => v is string,
    said: string,
  ): string | null => {
    const v = front[key];
    if (v === undefined || v === "") return null;
    if (!is(v))
      throw fail(
        422,
        "no-role",
        path + ": " + JSON.stringify(v) + " isn't one: " + said,
      );
    return v;
  };
  return {
    text: body,
    runsOn: {
      model: named("model", isModelName, MODEL_SAID),
      effort: named("effort", isEffortName, EFFORT_SAID),
    },
  };
}

/** `text` cut to `max` UTF-8 bytes on a line, `note` saying so at the cut; and whether it was. */
function capped(
  text: string,
  max: number,
  note: string,
): { readonly text: string; readonly cut: boolean } {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return { text, cut: false };
  let room = max - encoder.encode(note).length - 2;
  // Back over a character's continuation bytes, so none is cut in two.
  while (room > 0 && ((bytes[room] ?? 0) & 0xc0) === 0x80) room--;
  let head = new TextDecoder().decode(bytes.subarray(0, Math.max(0, room)));
  const line = head.lastIndexOf("\n");
  if (line > head.length / 2) head = head.slice(0, line);
  return { text: head + "\n\n" + note, cut: true };
}

/** The files at `commit`, each text or null (none there, not text, or too large to read). */
async function textsAt(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  commit: string,
  paths: readonly string[],
): Promise<readonly (string | null)[]> {
  if (paths.length === 0) return [];
  const { context } = access;
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, answer.subject.accountId),
    "blobs",
    { commit, paths: [...paths] },
  );
  if (!r.ok) throw fail(503, "unavailable", "engine: " + r.message);
  return paths.map((_, i) => r.value.files[i]?.text ?? null);
}

/**
 * Where the config keeps its roles, as the last pass read it. A config that doesn't parse may name
 * another folder, so it's refused with its line rather than read as the convention's.
 */
function rolesFolder(sql: SqlStorage): string {
  const row = RecordSql.selectSummary(sql);
  const stored =
    row === undefined ? null : (JSON.parse(row.body) as Record_.Stored | null);
  const error = stored?.configError ?? null;
  if (error !== null)
    throw fail(422, "no-role", ".githost/config doesn't parse: " + error);
  return stored?.roles ?? ROLES;
}

/**
 * What a guide's read needs before any file: a role's name, a default branch with commits, and the
 * roles folder its config names. Refused 422 no-role, saying which.
 */
function guideAt(
  access: Repo.ContextAccess,
  role: string,
): { readonly commit: string; readonly path: string } {
  const { context } = access;
  if (!ROLE.test(role))
    throw fail(422, "no-role", "role: a file's name in the roles folder");
  const commit = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  if (commit === undefined)
    throw fail(422, "no-role", "its repository has no commits yet");
  return { commit, path: rolesFolder(context.sql) + "/" + role + ".md" };
}

/**
 * GET /record/guide/check?role=: what guide() checks before it reads a file, so a start can be
 * refused in its request without the engine (the caller was authorized by the route). Whether the
 * role's file is there is the read's to say.
 */
function checkGuide(access: Repo.ContextAccess, role: string): void {
  guideAt(access, role);
}

/** GET /record/guide?role=: the guide for `role`, at the default branch's tip. */
async function guide(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  role: string,
): Promise<Record_.Guide> {
  const { context } = access;
  const { commit, path } = guideAt(access, role);
  const [own, agents, claude, settings, mcp] = await textsAt(
    access,
    answer,
    commit,
    [path, AGENTS, CLAUDE, SETTINGS, MCP],
  );
  if (own === null || own === undefined)
    throw fail(
      422,
      "no-role",
      "there's no " + path + " on " + context.entity.defaultBranch,
    );
  const kit = kitOf(settings ?? null, mcp ?? null);
  const { text: ownText, runsOn } = roleOf(path, own);
  const files = [path];
  let program: string | null = null;
  const tops = agentFiles(agents ?? null, claude ?? null);
  if (tops.length > 0) {
    files.push(...tops.map((t) => t.name));
    const wanted = importsOf(tops);
    const texts = await textsAt(access, answer, commit, wanted);
    const read = new Map(wanted.map((p, i) => [p, texts[i] ?? null]));
    files.push(...wanted.filter((p) => read.get(p) !== null));
    program = programOf(tops, read);
  }
  const whole = [
    ownText,
    PLATFORM_GUIDE,
    ...(program === null ? [] : [program]),
  ]
    .map((t) => t.trimEnd())
    .join("\n\n");
  const { text, cut } = capped(
    whole + "\n",
    GUIDE_MAX,
    "[githost: this guide was cut at " +
      String(GUIDE_MAX / 1024) +
      " KB. The rest is in its repository at " +
      commit.slice(0, 12) +
      ": " +
      files.join(", ") +
      ".]",
  );
  if (settings !== null && settings !== undefined) files.push(SETTINGS);
  if (mcp !== null && mcp !== undefined) files.push(MCP);
  return { role, commit, files, cut, text, kit, runsOn };
}

export {
  agentFiles,
  capped,
  checkGuide,
  guide,
  importLines,
  importsOf,
  kitOf,
  programOf,
  roleOf,
  GUIDE_MAX,
  MAX_IMPORTS,
};
