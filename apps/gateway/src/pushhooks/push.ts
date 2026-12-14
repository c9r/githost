// Push hooks on receive-pack (program project/hooks notebooks/design.md): after the engine's check
// and githost's own policy, before the CAS. The default branch's current registration judges every
// push (never the pushed commits' own). Subrequests: none when nothing matches; one Loader call when
// a program hook matches (plus one Repo DO call for the code on a cold isolate); one Repo DO call
// (the day's count) and one Loader call when the push registers a new register.ts. All fixed,
// whatever the push carries.
import type { Fetcher, Rpc } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { ZERO_ID } from "../wire";
import { mainModule, RUNTIME_VERSION } from "./sandbox";
import { checkRef, checkRegistered, registrationProblem } from "./check";
import type { Registering } from "./store";
import {
  type Builtins,
  type EngineChange,
  type EngineConfig,
  type EngineGithost,
  type EngineHooks,
  type HookEvent,
  type Registration,
  type RegistrationWrite,
  type Run,
  type SandboxInput,
  type SandboxPushedInput,
  type SandboxRefResult,
  type SandboxRef,
  type SandboxRegisterResult,
  type Verdict,
} from "./types";

/** Matchers, and globs per matcher, at most (crates/engine pushhooks.rs MATCHERS, GLOBS). */
export const MAX_MATCHERS = 64;
export const MAX_GLOBS = 32;
/** The matchers' header, at most (a registration past it is refused when pushed). */
export const MAX_SPEC = 4096;
/** The gateway's wall clock on one Loader call. Production's CPU cap is the Loader's `limits`. */
export const HOOKS_WALL_MS = 5_000;
/** The Loader's limits on every call: CPU per call, and no subrequests (it has nothing to make them with). */
export const HOOK_LIMITS = { cpuMs: 50, subRequests: 0 };
const COMPATIBILITY_DATE = "2026-12-01";
/** The push option an admin skips the program's hooks with. */
export const SKIP_OPTION = "githost.hooks";
const MODULE = "register.ts";
/** githost itself, for its own refusals (who may change the hooks). */
const HOST = "githost";
export const BUILTIN = "keep-comments";

// ---- the matchers sent to the engine ----

interface SpecMatcher {
  p: string[];
  c: boolean;
  /** A built-in: the engine gives it a glob budget of its own (pushhooks.rs GLOB_STEPS). */
  b?: true;
}

/**
 * A path glob nothing matches: git paths never hold NUL. Hooks of the other event keep their index
 * in the spec (the answer's `m` is registration order), at one glob step a path.
 */
const NEVER = "\u0000";

/**
 * The engine's matchers for `reg`'s hooks of `event`: every hook in registration order (another
 * event's matching nothing), then, for `push`, keep-comments (paths only) if on.
 */
export function matchers(
  reg: Registration,
  event: HookEvent = "push",
): SpecMatcher[] {
  // A registration that fails its checks (stored before them) sends none: judge() refuses for it,
  // and the engine still answers the .githost/ push that fixes it.
  if (registrationProblem(reg) !== null) return [];
  const out: SpecMatcher[] = reg.hooks.map((h) =>
    h.event === event
      ? { p: h.paths ?? [], c: h.content }
      : { p: [NEVER], c: false },
  );
  const kept = reg.builtins[BUILTIN];
  if (event === "push" && kept !== null)
    out.push({ p: kept, c: false, b: true });
  return out;
}

export function specHeader(
  reg: Registration,
  event: HookEvent = "push",
): string {
  return encodeURIComponent(JSON.stringify({ m: matchers(reg, event) }));
}

// ---- refs ----

/**
 * A ref glob: `*` within a segment, `**` across; anything else literal. Matched in
 * O(pattern × ref) steps, never backtracking: the globs are register.ts's, and a RegExp of
 * `**a**a**a**a**a**a` against a long ref name took minutes of the gateway's CPU.
 */
export function refMatches(pattern: string, ref: string): boolean {
  // can[j]: the pattern so far matches ref's first j characters.
  let can = new Uint8Array(ref.length + 1);
  can[0] = 1;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    const next = new Uint8Array(ref.length + 1);
    if (c === "*") {
      const across = pattern.charAt(i + 1) === "*";
      if (across) i++;
      for (let j = 0; j <= ref.length; j++)
        next[j] =
          can[j] === 1 ||
          (j > 0 && next[j - 1] === 1 && (across || ref.charAt(j - 1) !== "/"))
            ? 1
            : 0;
    } else
      for (let j = 1; j <= ref.length; j++)
        next[j] = can[j - 1] === 1 && ref.charAt(j - 1) === c ? 1 : 0;
    can = next;
  }
  return can[ref.length] === 1;
}

/** Refs hooks judge: branches, not the merge queue's own. */
export function judged(ref: string): boolean {
  return (
    ref.startsWith("refs/heads/") &&
    !ref.startsWith("refs/heads/gh-readonly-queue/")
  );
}

// ---- built-ins, natively ----

/** keep-comments: a file under its paths can't be deleted (a rename keeps it). */
export function keepComments(
  changes: EngineChange[],
  index: number,
  cut: boolean,
): Verdict {
  if (cut)
    return {
      refuse: `${BUILTIN} couldn't see every path this push changes (over 1,000, or too large a tree to compare). Push in smaller pieces.`,
      by: BUILTIN,
    };
  const gone = changes.filter((c) => c.status === "D" && c.m.includes(index));
  if (gone.length === 0) return null;
  const shown = gone
    .slice(0, 5)
    .map((c) => c.path)
    .join(", ");
  const more = gone.length > 5 ? ` and ${gone.length - 5} more` : "";
  return {
    refuse: `${shown}${more}: a conversation's files are kept. Instead of deleting one, empty its body and set \`deleted: true\` in its front matter.`,
    by: BUILTIN,
  };
}

// ---- registering ----

const NO_BUILTINS: Builtins = { [BUILTIN]: null };

function builtinsOf(config: EngineConfig | undefined): Builtins | string {
  const none = NO_BUILTINS;
  if (config === undefined) return none;
  if ("error" in config) return `.githost/config: ${config.error}`;
  const b = config.builtins?.[BUILTIN];
  if (b === undefined) return none;
  const list = typeof b === "string" ? [b] : b;
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string"))
    return `.githost/config: builtins: ${BUILTIN} is a list of globs`;
  if (list.length > MAX_GLOBS)
    return `.githost/config: builtins: ${BUILTIN} has at most ${MAX_GLOBS} globs`;
  return { [BUILTIN]: list as string[] };
}

export interface Registered {
  write: RegistrationWrite;
  warnings: string[];
}

/**
 * The registration a push to the default branch that changes `.githost/` makes: config parsed,
 * register.ts compiled (the engine) and run once in the Loader. A string: why it's refused.
 */
export async function register(
  env: Env,
  repoKey: string,
  g: EngineGithost,
  current: Registration | null = null,
  admit?: () => Promise<Registering>,
): Promise<Registered | string> {
  if (g.tree === undefined)
    return {
      write: { ref: g.ref, registration: null, code: null },
      warnings: [],
    };
  const builtins = builtinsOf(g.config);
  if (typeof builtins === "string") return builtins;
  const warnings =
    g.config !== undefined && !("error" in g.config)
      ? (g.config.warnings ?? []).map((w) => `.githost/config: ${w}`)
      : [];
  let hooks: Registration["hooks"] = [];
  let code: string | null = null;
  let bundle: string | null = null;
  if (
    g.register !== undefined &&
    current !== null &&
    g.register.oid === current.bundle
  ) {
    // register.ts unchanged (a config edit): its hooks stand, no Loader call; the stored code is kept.
    hooks = current.hooks;
    bundle = current.bundle;
  } else if (g.register !== undefined) {
    if (g.register.source === undefined)
      return g.register.error ?? "register.ts couldn't be read";
    // Only a registering push evaluates the stripper (platform-lead: no cost to other requests).
    const stripped = (await import("./strip")).strip(g.register.source);
    if ("error" in stripped) return stripped.error;
    code = stripped.code;
    bundle = g.register.oid;
    // A new Dynamic Worker: counted against the day's (store.ts REGISTERING_PER_DAY).
    if (admit !== undefined) {
      const a = await admit();
      if (!a.ok) return pastRegistering(a);
    }
    if (env.HookLoader === undefined)
      return `${HOOKS_OFF}, so register.ts can't be registered. Its operator can turn them on ("hooks": true in the instance's githost.config.jsonc).`;
    const got = await callLoader<unknown>(
      env,
      repoKey,
      bundle,
      async () => code ?? "",
      (w) => w.register(),
    );
    // Checked, never trusted: register.ts shares the runtime's isolate (check.ts).
    const checked = checkRegistered(got);
    if ("error" in checked) return `register.ts: ${checked.error}`;
    hooks = checked.map((h) => ({ module: MODULE, ...h }));
  }
  const registration: Registration = { tree: g.tree, bundle, hooks, builtins };
  const m = matchers(registration);
  if (
    m.length > MAX_MATCHERS ||
    m.some((x) => x.p.length > MAX_GLOBS) ||
    specHeader(registration).length > MAX_SPEC
  )
    return `register.ts registers too many matchers: at most ${MAX_MATCHERS} hooks of ${MAX_GLOBS} globs, ${MAX_SPEC} bytes in all. Combine hooks, or use broader globs.`;
  return { write: { ref: g.ref, registration, code }, warnings };
}

/** The refusal past the day's registrations: when it resets, and the ways out that stay open. */
export function pastRegistering(a: Registering): string {
  const left = Math.max(0, a.resets - Date.now());
  const h = Math.floor(left / 3_600_000);
  const m = Math.ceil((left % 3_600_000) / 60_000);
  return `this repository has registered ${a.count} new register.ts today, the most a day (${a.limit}). The count starts again at ${new Date(a.resets).toISOString().slice(11, 16)} UTC, in ${h > 0 ? `${h} h ` : ""}${m} min. Until then an admin can still push past today's hooks with -o ${SKIP_OPTION}=skip, or remove .githost/register.ts: neither registers anything.`;
}

// ---- the Loader ----

/** The Dynamic Worker's entrypoint: the runtime's two methods (sandbox.ts mainModule). */
export interface HookWorker extends Rpc.WorkerEntrypointBranded {
  register(): Promise<SandboxRegisterResult>;
  push(input: SandboxInput): Promise<SandboxRefResult[]>;
  pushed(input: SandboxPushedInput): Promise<unknown>;
}

export class HooksTimedOut extends Error {}

/**
 * Why hooks didn't run on an instance that turned them off (its `hooks` flag, which leaves the
 * Worker Loader unbound): registered hooks are skipped and recorded, a new register.ts is refused.
 */
export const HOOKS_OFF = "hooks are off on this instance";

/** One call to `bundle`'s Dynamic Worker: no network, no bindings, CPU-capped; raced against HOOKS_WALL_MS. */
export async function callLoader<T>(
  env: Env,
  repoKey: string,
  bundle: string,
  code: () => Promise<string>,
  run: (w: Fetcher<HookWorker>) => Promise<T>,
): Promise<T> {
  const loader = env.HookLoader;
  if (loader === undefined)
    throw new Error("this host runs no hooks (no Worker Loader bound)");
  const worker = loader.get(
    `${repoKey}:${bundle}:${RUNTIME_VERSION}`,
    async () => ({
      compatibilityDate: COMPATIBILITY_DATE,
      mainModule: "main.js",
      modules: { "main.js": mainModule(), "register.js": await code() },
      globalOutbound: null,
      env: {},
      limits: HOOK_LIMITS,
    }),
  );
  const entry = worker.getEntrypoint<HookWorker>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(entry),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new HooksTimedOut("timed out")),
          HOOKS_WALL_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---- judging a push ----

export interface Update {
  ref: string;
  old: string;
  new: string;
}

export interface Judged {
  /** Refs refused, with the report-status reason. */
  refused: Map<string, string>;
  /** `remote:` lines for the pusher. */
  lines: string[];
  runs: Run[];
  registration?: RegistrationWrite | undefined;
}

export interface JudgeInput {
  env: Env;
  repoKey: string;
  /** The current registration (the Repo DO's, with the push's start); null: none. */
  reg: Registration | null;
  engine: EngineHooks | undefined;
  updates: Update[];
  pusher: { name: string; kind: string };
  admin: boolean;
  /** A path grant naming the hooks' files allowed this push's change to them (git.ts). */
  hooksGranted: boolean;
  /** `-o githost.hooks=skip`. */
  skip: boolean;
  /** register.ts's code, for a cold isolate (one Repo DO call). */
  bundleCode: (bundle: string) => Promise<string>;
  /** Admit and count a registering push (one Repo DO call, only when the push brings a new register.ts). */
  registering: () => Promise<Registering>;
}

const refusalLine = (ref: string, v: { refuse: string; by: string }) => {
  const who =
    v.by === HOST
      ? HOST
      : v.by === BUILTIN
        ? `githost's ${BUILTIN} (built in)`
        : v.by === MODULE
          ? MODULE
          : `${MODULE}'s hook ${v.by}`;
  return `${who} refused ${ref}:\n  ${v.refuse.split("\n").join("\n  ")}`;
};

/** The report-status reason of a change to the hooks by someone who may not make it. */
export const HOOKS_ADMIN_ONLY = "refused: only an admin can change the hooks";

const ngOf = (v: { by: string }) =>
  v.by === HOST
    ? HOOKS_ADMIN_ONLY
    : v.by === BUILTIN
      ? `refused by ${BUILTIN}`
      : v.by === MODULE
        ? `refused: ${MODULE} failed`
        : `refused by hook ${v.by}`;

export async function judge(x: JudgeInput): Promise<Judged> {
  const out: Judged = { refused: new Map(), lines: [], runs: [] };
  const refuse = (ref: string, v: { refuse: string; by: string }) => {
    out.refused.set(ref, ngOf(v));
    out.lines.push(refusalLine(ref, v));
  };
  const g = x.engine?.githost;
  // The registration this push makes, if it changes .githost/ on the default branch: an admin's.
  if (g !== undefined && x.updates.some((u) => u.ref === g.ref)) {
    // What judges pushes (register.ts, config's built-ins) is an admin's to change; the record's
    // places in .githost/config (status:, issues:, …) stay any writer's, as before hooks.
    const next = g.tree === undefined ? undefined : builtinsOf(g.config);
    const judging =
      (g.register?.oid ?? null) !== (x.reg?.bundle ?? null) ||
      (typeof next !== "string" &&
        JSON.stringify(next ?? NO_BUILTINS) !==
          JSON.stringify(x.reg?.builtins ?? NO_BUILTINS));
    if (judging && !x.admin && x.hooksGranted !== true) {
      refuse(g.ref, {
        refuse: `only a repository admin, or a grant naming .githost/, can change the hooks (.githost/register.ts, or builtins: in .githost/config) on ${g.ref.replace(/^refs\/heads\//, "")}. Put the change on a branch and ask an admin to land it.`,
        by: HOST,
      });
    } else {
      let made: Registered | string;
      try {
        made = await register(x.env, x.repoKey, g, x.reg, x.registering);
      } catch (e) {
        made = `register.ts couldn't run: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (typeof made === "string") refuse(g.ref, { refuse: made, by: MODULE });
      else {
        out.registration = made.write;
        out.lines.push(...made.warnings);
      }
    }
  }
  const reg = x.reg;
  if (reg === null) return out;
  // A stored registration that fails check.ts (written before it): register.ts failed. Every
  // judged update is refused, but for an admin's way out, which works as ever.
  const broken = registrationProblem(reg);
  if (broken !== null) {
    for (const u of x.updates) {
      if (!judged(u.ref) || out.refused.has(u.ref)) continue;
      const recovery =
        x.admin && g !== undefined && g.ref === u.ref && !g.outside;
      if (x.skip || recovery)
        out.lines.push(
          `hooks skipped for ${u.ref}: ${recovery ? "an admin's push that changes only .githost/" : `-o ${SKIP_OPTION}=skip by an admin`}`,
        );
      else
        refuse(u.ref, {
          refuse: `the registered hooks are invalid (${broken}). An admin can push a fix to .githost/ on its own, or push with -o ${SKIP_OPTION}=skip.`,
          by: MODULE,
        });
    }
    return out;
  }
  const byRef = new Map((x.engine?.refs ?? []).map((r) => [r.ref, r]));
  const kcIndex = reg.builtins[BUILTIN] !== null ? reg.hooks.length : -1;
  const toRun: SandboxRef[] = [];
  const base = (u: Update) => ({ ref: u.ref, old: u.old, new: u.new });
  const run = (
    u: Update,
    hook: string,
    outcome: Run["outcome"],
    message: string | null,
    ms = 0,
  ): Run => ({
    ...base(u),
    hook,
    event: "push",
    outcome,
    message,
    ms,
    bundle: hook === BUILTIN ? null : reg.bundle,
  });
  for (const u of x.updates) {
    if (!judged(u.ref) || out.refused.has(u.ref)) continue;
    const e = byRef.get(u.ref);
    const changes = e?.changes ?? [];
    const cut = new Set(e?.cut ?? []);
    // Built-ins: always, natively, whatever the program's hooks do. Deletions of the branch carry
    // no changes, so nothing here refuses them.
    const kc =
      kcIndex >= 0 && u.new !== ZERO_ID
        ? keepComments(changes, kcIndex, cut.has(kcIndex))
        : null;
    if (
      kcIndex >= 0 &&
      (kc !== null || changes.some((c) => c.m.includes(kcIndex)))
    )
      out.runs.push(
        run(u, BUILTIN, kc === null ? "pass" : "refuse", kc?.refuse ?? null),
      );
    // The program's hooks that match: by ref, and by path (a hook without paths: every update).
    const matched = reg.hooks.flatMap((h, i) =>
      h.event === "push" &&
      (h.ref === null ? true : h.ref.some((p) => refMatches(p, u.ref))) &&
      (h.paths === null || changes.some((c) => c.m.includes(i)) || cut.has(i))
        ? [i]
        : [],
    );
    // An admin's .githost/-only push to the default branch skips them (the way out of a broken
    // hook), and so does an admin's `-o githost.hooks=skip`. Recorded as skipped, never passed.
    const recovery =
      x.admin && g !== undefined && g.ref === u.ref && !g.outside;
    if (matched.length > 0 && (x.skip || recovery)) {
      for (const i of matched)
        out.runs.push(
          run(
            u,
            reg.hooks[i]?.name ?? "",
            "skipped",
            recovery
              ? "an admin's push that changes only .githost/"
              : `an admin skipped hooks (-o ${SKIP_OPTION}=skip)`,
          ),
        );
      out.lines.push(
        `hooks skipped for ${u.ref}: ${recovery ? "an admin's push that changes only .githost/" : `-o ${SKIP_OPTION}=skip by an admin`}`,
      );
      if (kc !== null) refuse(u.ref, kc);
      continue;
    }
    // Fail closed on what a matched hook asked for and couldn't see, unless it takes part of a push.
    const blind = matched.flatMap((i) => {
      const h = reg.hooks[i];
      if (h === undefined || h.partial) return [];
      if (cut.has(i))
        return [
          { h: h.name, why: "over 1,000 changed paths, or too large a tree" },
        ];
      const om = h.content
        ? changes.find((c) => c.m.includes(i) && c.omitted !== undefined)
        : undefined;
      if (om !== undefined)
        return [
          {
            h: h.name,
            why:
              om.omitted === "size"
                ? `${om.path} is over 64 KiB`
                : om.omitted === "total"
                  ? "the push's text is over 1 MiB in all"
                  : `${om.path} couldn't be read`,
          },
        ];
      return [];
    });
    const first = blind[0];
    if (first !== undefined) {
      for (const b of blind)
        out.runs.push(
          run(u, b.h, "cut", `couldn't see all of this push: ${b.why}`),
        );
      refuse(u.ref, {
        refuse: `couldn't see all of this push: ${first.why}. Push in smaller pieces, or, if the hook can judge part of a push, set partial: true in its matcher.`,
        by: first.h,
      });
      continue;
    }
    if (matched.length === 0) {
      if (kc !== null) refuse(u.ref, kc);
      continue;
    }
    toRun.push({
      ...base(u),
      changes: changes.filter((c) => c.m.some((i) => matched.includes(i))),
      hooks: matched,
      builtin: kc,
    });
  }
  if (toRun.length === 0) return out;
  // Hooks registered before the instance turned them off: skipped and recorded, never a refusal
  // (built-ins are the gateway's own and still judge).
  if (x.env.HookLoader === undefined) {
    for (const r of toRun) {
      for (const i of r.hooks)
        out.runs.push(run(r, reg.hooks[i]?.name ?? "", "skipped", HOOKS_OFF));
      out.lines.push(`hooks skipped for ${r.ref}: ${HOOKS_OFF}`);
      if (r.builtin !== null) refuse(r.ref, r.builtin);
    }
    return out;
  }
  const bundle = reg.bundle;
  let results: unknown;
  const t = Date.now();
  try {
    if (bundle === null) throw new Error("no register.ts is registered");
    results = await callLoader<unknown>(
      x.env,
      x.repoKey,
      bundle,
      () => x.bundleCode(bundle),
      (w) => w.push({ pusher: x.pusher, refs: toRun }),
    );
  } catch (e) {
    const timedOut = e instanceof HooksTimedOut;
    const why = timedOut
      ? `timed out after ${HOOKS_WALL_MS / 1000} s`
      : `couldn't run: ${e instanceof Error ? e.message : String(e)}`;
    for (const r of toRun) {
      for (const i of r.hooks)
        out.runs.push(
          run(
            r,
            reg.hooks[i]?.name ?? "",
            timedOut ? "timeout" : "threw",
            why,
            Date.now() - t,
          ),
        );
      refuse(r.ref, {
        refuse: `the hooks ${why}. An admin can push a fix to .githost/ on its own, or push with -o ${SKIP_OPTION}=skip.`,
        by: MODULE,
      });
    }
    return out;
  }
  // Inside the isolate the clock stands still between I/O (Workers' timers), so a hook can't time
  // itself: every run of this call records the call, isolate start included, timed here across it.
  const took = Date.now() - t;
  for (const r of toRun) {
    // Checked, never trusted (check.ts): a refusal is a matched hook's, or register.ts's.
    const got = checkRef(
      results,
      r.ref,
      r.hooks.flatMap((i) => reg.hooks[i]?.name ?? []),
      HOOKS_WALL_MS,
      r.builtin === null ? null : BUILTIN,
    );
    let v: Verdict =
      got === null
        ? { refuse: "the hooks gave no answer", by: MODULE }
        : got.verdict;
    // Wrapped, never bypassed: a built-in's refusal stands whatever the program's hooks answered,
    // and is said in the gateway's own words (never the sandbox's text under the built-in's name).
    if ((v === null || v.by === BUILTIN) && r.builtin !== null) v = r.builtin;
    for (const h of got?.runs ?? [])
      out.runs.push(
        run(
          r,
          h.hook,
          h.outcome,
          h.message,
          h.outcome === "not-reached" ? 0 : took,
        ),
      );
    out.lines.push(...(got?.logs ?? []).map((l) => `${MODULE}: ${l}`));
    if (v !== null) refuse(r.ref, v);
  }
  return out;
}
