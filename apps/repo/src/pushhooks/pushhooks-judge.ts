// Judging ref updates by the push hooks: main's gateway pushhooks/push.ts, with its Loader calls
// made through the hooks leaf's client (apps/hooks), and the day's registrations admitted from the
// count start read (commit counts them). Runs in RepoService on a push, between the engine's answer
// and commit, and in RepoDomain on its own writes (pushhooks-write.ts). Pure but for the leaf.
//
// Subrequests: none when nothing matches; one /pre-receive when a program hook matches; one /register
// when the update brings a new register.ts. Fixed, whatever the push carries.
import {
  register as leafRegister,
  judge as leafJudge,
  type HooksService,
} from "@githost/hooks/client";
import { HOOKS_WALL_MS } from "@githost/hooks/contract";
import {
  reactsTo,
  type Builtins,
  type EngineChange,
  type EngineConfig,
  type EngineGithost,
  type EngineHooks,
  type HookEvent,
  type Registration,
  type Run,
  type SandboxRef,
  type Verdict as HookVerdict,
} from "@githost/hooks/types";
import type { HookChanges, HookSpec } from "@githost/engine/contract";
import { ZERO_OID } from "../refs/refs.ts";
import {
  checkRef,
  checkRegistered,
  registrationProblem,
} from "./pushhooks-check.ts";
import {
  BUILTIN,
  MAX_GLOBS,
  MAX_MATCHERS,
  MAX_SPEC,
  MODULE,
  SKIP_OPTION,
  type Registering,
  type RegistrationWrite,
  type Verdict,
} from "./pushhooks.ts";

// ---- the matchers sent to the engine ----

/**
 * A path glob nothing matches: git paths never hold NUL. Hooks of the other event keep their index
 * in the spec (the answer's `m` is registration order), at one glob step a path.
 */
const NEVER = "\u0000";

/**
 * The engine's matchers for `reg`'s hooks of `event`: every hook in registration order (another
 * event's matching nothing), then, for `pre-receive`, keep-comments (paths only) if on. A registration
 * that fails its checks sends none: judge() refuses for it, and the engine still answers the
 * .githost/ push that fixes it.
 */
function matchers(
  reg: Registration,
  event: HookEvent = "pre-receive",
): HookSpec["m"] {
  if (registrationProblem(reg) !== null) return [];
  const out: HookSpec["m"] = reg.hooks.map((h) =>
    h.event === event
      ? { p: h.paths ?? [], c: h.content, b: false }
      : { p: [NEVER], c: false, b: false },
  );
  const kept = reg.builtins[BUILTIN];
  if (event === "pre-receive" && kept !== null)
    out.push({ p: kept, c: false, b: true });
  return out;
}

/** The engine's spec for `reg`, null without one: what ReceiveHead.hooks carries. */
function specOf(
  reg: Registration | null,
  event: HookEvent = "pre-receive",
): HookSpec | null {
  return reg === null ? null : { m: matchers(reg, event) };
}

/** The spec's size as main measured it (its header): the cap a registration must fit. */
function specSize(reg: Registration): number {
  const m = matchers(reg).map((x) =>
    x.b ? { p: x.p, c: x.c, b: true } : { p: x.p, c: x.c },
  );
  return encodeURIComponent(JSON.stringify({ m })).length;
}

// ---- refs ----

/**
 * A ref glob: `*` within a segment, `**` across; anything else literal. Matched in
 * O(pattern × ref) steps, never backtracking: the globs are register.ts's.
 */
function refMatches(pattern: string, ref: string): boolean {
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

/** The hooks of `reg` that hear `event`, by index: a push's, those whose `ref` covers the one it moved. */
function hearers(
  reg: Registration,
  event: string,
  ref: string | null,
): number[] {
  return reg.hooks.flatMap((h, i) =>
    reactsTo(h, event) &&
    (ref === null || h.ref === null || h.ref.some((p) => refMatches(p, ref)))
      ? [i]
      : [],
  );
}

/** Refs hooks judge: branches, not the merge queue's own. */
function judged(ref: string): boolean {
  return (
    ref.startsWith("refs/heads/") &&
    !ref.startsWith("refs/heads/gh-readonly-queue/")
  );
}

// ---- the engine's answer ----

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `.githost/config` as the engine parsed it (config.rs), read as main's types have it. */
function configOf(
  v: { [k: string]: unknown } | undefined,
): EngineConfig | undefined {
  if (v === undefined) return undefined;
  if (typeof v.error === "string") return { error: v.error };
  return {
    keys: isObject(v.keys) ? v.keys : {},
    builtins: isObject(v.builtins) ? v.builtins : undefined,
    warnings: Array.isArray(v.warnings)
      ? v.warnings.filter((w): w is string => typeof w === "string")
      : undefined,
  };
}

/** The engine contract's push-hooks answer, as the judge reads it. */
function engineHooksOf(h: HookChanges | undefined): EngineHooks | undefined {
  if (h === undefined) return undefined;
  const g = h.githost;
  return {
    refs: h.refs,
    githost:
      g === undefined
        ? undefined
        : {
            ref: g.ref,
            tree: g.tree,
            outside: g.outside,
            register: g.register,
            config: configOf(g.config),
          },
  };
}

// ---- built-ins, natively ----

/** keep-comments: a file under its paths can't be deleted (a rename keeps it). */
function keepComments(
  changes: readonly EngineChange[],
  index: number,
  cut: boolean,
): HookVerdict {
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
  const more = gone.length > 5 ? ` and ${String(gone.length - 5)} more` : "";
  return {
    refuse: `${shown}${more}: a conversation's files are kept. Instead of deleting one, empty its body and set \`deleted: true\` in its front matter.`,
    by: BUILTIN,
  };
}

// ---- registering ----

const NO_BUILTINS: Builtins = { [BUILTIN]: null };

function builtinsOf(config: EngineConfig | undefined): Builtins | string {
  if (config === undefined) return NO_BUILTINS;
  if ("error" in config) return `.githost/config: ${config.error}`;
  const b = config.builtins?.[BUILTIN];
  if (b === undefined) return NO_BUILTINS;
  const list: unknown = typeof b === "string" ? [b] : b;
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string"))
    return `.githost/config: builtins: ${BUILTIN} is a list of globs`;
  if (list.length > MAX_GLOBS)
    return `.githost/config: builtins: ${BUILTIN} has at most ${String(MAX_GLOBS)} globs`;
  return { [BUILTIN]: list.filter((x): x is string => typeof x === "string") };
}

/** The refusal past the day's registrations: when it resets, and the ways out that stay open. */
function pastRegistering(a: Registering, now: number): string {
  const left = Math.max(0, a.resets - now);
  const h = Math.floor(left / 3_600_000);
  const m = Math.ceil((left % 3_600_000) / 60_000);
  return `this repository has registered ${String(a.count)} new register.ts today, the most a day (${String(a.limit)}). The count starts again at ${new Date(a.resets).toISOString().slice(11, 16)} UTC, in ${h > 0 ? `${String(h)} h ` : ""}${String(m)} min. Until then, removing .githost/register.ts still works, and an admin can push past today's hooks with -o ${SKIP_OPTION}=skip: neither registers anything.`;
}

interface Registered {
  readonly write: RegistrationWrite;
  readonly warnings: readonly string[];
  /** A new register.ts was loaded. */
  readonly loaded: boolean;
}

/** What the judge needs of the world: the leaf, the repository's key, and the clock. */
interface Leaf {
  readonly hooks: HooksService;
  readonly key: string;
  readonly now: number;
}

/**
 * The registration an update of the default branch that changes `.githost/` makes: config parsed,
 * register.ts stripped and registered once in the leaf. A string: why it's refused.
 */
async function register(
  leaf: Leaf,
  g: EngineGithost,
  current: Registration | null,
  registering: Registering,
): Promise<Registered | string> {
  if (g.tree === undefined)
    return {
      write: { ref: g.ref, registration: null, code: null },
      warnings: [],
      loaded: false,
    };
  const builtins = builtinsOf(g.config);
  if (typeof builtins === "string") return builtins;
  const warnings =
    g.config !== undefined && !("error" in g.config)
      ? (g.config.warnings ?? []).map((w) => `.githost/config: ${w}`)
      : [];
  let hooks: Registration["hooks"] = [];
  let permissions: Registration["permissions"] = null;
  let code: string | null = null;
  let bundle: string | null = null;
  let loaded = false;
  if (
    g.register !== undefined &&
    current !== null &&
    g.register.oid === current.bundle
  ) {
    // register.ts unchanged (a config edit): its hooks stand, no leaf call; the stored code is kept.
    hooks = current.hooks;
    permissions = current.permissions;
    bundle = current.bundle;
  } else if (g.register !== undefined) {
    if (g.register.source === undefined)
      return g.register.error ?? "register.ts couldn't be read";
    if (registering.count >= registering.limit)
      return pastRegistering(registering, leaf.now);
    // Only a registering update evaluates the stripper: no cost to any other request.
    const stripped = (await import("./pushhooks-strip.ts")).strip(
      g.register.source,
    );
    if ("error" in stripped) return stripped.error;
    code = stripped.code;
    bundle = g.register.oid;
    loaded = true;
    const got = await leafRegister(leaf.hooks, { key: leaf.key, bundle, code });
    if (!got.ran) return `register.ts ${got.message}`;
    // Checked, never trusted: register.ts shares the runtime's isolate.
    const checked = checkRegistered(got.result);
    if ("error" in checked) return `register.ts: ${checked.error}`;
    hooks = checked.hooks.map((h) => ({ module: MODULE, ...h }));
    permissions = checked.permissions;
  }
  const registration: Registration = {
    tree: g.tree,
    bundle,
    hooks,
    builtins,
    permissions,
  };
  const m = matchers(registration);
  if (
    m.length > MAX_MATCHERS ||
    m.some((x) => x.p.length > MAX_GLOBS) ||
    specSize(registration) > MAX_SPEC
  )
    return `register.ts registers too many matchers: at most ${String(MAX_MATCHERS)} hooks of ${String(MAX_GLOBS)} globs, ${String(MAX_SPEC)} bytes in all. Combine hooks, or use broader globs.`;
  return { write: { ref: g.ref, registration, code }, warnings, loaded };
}

// ---- judging ----

interface Update {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
}

interface JudgeInput {
  readonly leaf: Leaf;
  /** The stored registration and its code; null: none. */
  readonly reg: Registration | null;
  readonly code: string | null;
  readonly engine: EngineHooks | undefined;
  readonly updates: readonly Update[];
  readonly pusher: { readonly name: string; readonly kind: string };
  readonly admin: boolean;
  /** `-o githost.hooks=skip`, an admin's. */
  readonly skip: boolean;
  readonly registering: Registering;
}

const refusalLine = (
  ref: string,
  v: { refuse: string; by: string },
): string => {
  const who =
    v.by === BUILTIN
      ? `githost's ${BUILTIN} (built in)`
      : v.by === MODULE
        ? MODULE
        : `${MODULE}'s hook ${v.by}`;
  return `${who} refused ${ref}:\n  ${v.refuse.split("\n").join("\n  ")}`;
};

/** The most of a refusal's first line its `ng` reason carries. */
const REASON_MAX = 100;

/**
 * The refusal's first line, bounded: git prints the `ng` reason on the `! [remote rejected]` line,
 * which survives a pusher's `| tail` when the `remote:` lines above it don't (program#396).
 */
const reasonOf = (refuse: string): string => {
  const first =
    refuse
      .split("\n")
      .find((l) => l.trim() !== "")
      ?.trim() ?? "";
  // By code point, so a cut never splits a surrogate pair into U+FFFD.
  const points = Array.from(first);
  return points.length > REASON_MAX
    ? `${points.slice(0, REASON_MAX - 1).join("")}…`
    : first;
};

const ngOf = (v: { refuse: string; by: string }): string => {
  const said = reasonOf(v.refuse);
  const base =
    v.by === BUILTIN
      ? `refused by ${BUILTIN}`
      : v.by === MODULE
        ? `refused: ${MODULE} failed`
        : `refused by hook ${v.by}`;
  return said === "" ? base : `${base}: ${said}`;
};

/** Judge `x.updates` by the stored registration, and register what the push changes in .githost/. */
async function judge(x: JudgeInput): Promise<Verdict> {
  const refused = new Map<string, string>();
  const lines: string[] = [];
  const runs: Run[] = [];
  let registration: RegistrationWrite | null = null;
  let registered = false;
  const refuse = (ref: string, v: { refuse: string; by: string }): void => {
    refused.set(ref, ngOf(v));
    lines.push(refusalLine(ref, v));
  };
  const verdict = (): Verdict => ({
    judgedBy:
      x.reg === null ? null : { tree: x.reg.tree, bundle: x.reg.bundle },
    refused: [...refused],
    lines,
    runs,
    registration,
    registered,
  });
  const g = x.engine?.githost;
  // The registration this push makes, if it changes .githost/ on the default branch: code in the
  // repository, so it's whoever's may push there.
  if (g !== undefined && x.updates.some((u) => u.ref === g.ref)) {
    let made: Registered | string;
    try {
      made = await register(x.leaf, g, x.reg, x.registering);
    } catch (e) {
      made = `register.ts couldn't run: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (typeof made === "string") refuse(g.ref, { refuse: made, by: MODULE });
    else {
      registration = made.write;
      registered = made.loaded;
      lines.push(...made.warnings);
    }
  }
  const reg = x.reg;
  if (reg === null) return verdict();
  // A stored registration that fails the checks: register.ts doesn't load. Every judged update is
  // refused but a repair (a push that changes only .githost/), whoever's: no push can make the
  // stored one fail, so this lets no one past a rule, where a hook that throws on a push would.
  const broken = registrationProblem(reg);
  const skipLine = (ref: string, recovery: boolean): string =>
    `hooks skipped for ${ref}: ${recovery ? "a push that changes only .githost/" : `-o ${SKIP_OPTION}=skip by an admin`}`;
  if (broken !== null) {
    for (const u of x.updates) {
      if (!judged(u.ref) || refused.has(u.ref)) continue;
      const recovery = g !== undefined && g.ref === u.ref && !g.outside;
      if (x.skip || recovery) lines.push(skipLine(u.ref, recovery));
      else
        refuse(u.ref, {
          refuse: `the registered hooks are invalid (${broken}). Push a fix to .githost/ on its own, or an admin can push with -o ${SKIP_OPTION}=skip.`,
          by: MODULE,
        });
    }
    return verdict();
  }
  const byRef = new Map((x.engine?.refs ?? []).map((r) => [r.ref, r]));
  const kcIndex = reg.builtins[BUILTIN] !== null ? reg.hooks.length : -1;
  const toRun: SandboxRef[] = [];
  const run = (
    u: Update,
    hook: string,
    outcome: Run["outcome"],
    message: string | null,
    ms = 0,
  ): Run => ({
    ref: u.ref,
    old: u.old,
    new: u.new,
    hook,
    event: "pre-receive",
    outcome,
    message,
    ms,
    bundle: hook === BUILTIN ? null : reg.bundle,
  });
  for (const u of x.updates) {
    if (!judged(u.ref) || refused.has(u.ref)) continue;
    const e = byRef.get(u.ref);
    const changes = e?.changes ?? [];
    const cut = new Set(e?.cut ?? []);
    // Built-ins: always, natively, whatever the program's hooks do. Deletions of the branch carry
    // no changes, so nothing here refuses them.
    const kc =
      kcIndex >= 0 && u.new !== ZERO_OID
        ? keepComments(changes, kcIndex, cut.has(kcIndex))
        : null;
    if (
      kcIndex >= 0 &&
      (kc !== null || changes.some((c) => c.m.includes(kcIndex)))
    )
      runs.push(
        run(u, BUILTIN, kc === null ? "pass" : "refuse", kc?.refuse ?? null),
      );
    // The program's hooks that match: by ref, and by path (a hook without paths: every update).
    const matched = reg.hooks.flatMap((h, i) =>
      h.event === "pre-receive" &&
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
        runs.push(
          run(
            u,
            reg.hooks[i]?.name ?? "",
            "skipped",
            recovery
              ? "an admin's push that changes only .githost/"
              : `an admin skipped hooks (-o ${SKIP_OPTION}=skip)`,
          ),
        );
      lines.push(skipLine(u.ref, recovery));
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
        runs.push(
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
      ref: u.ref,
      old: u.old,
      new: u.new,
      changes: changes.filter((c) => c.m.some((i) => matched.includes(i))),
      cut: matched.filter((i) => cut.has(i)),
      hooks: matched,
      builtin: kc,
    });
  }
  if (toRun.length === 0) return verdict();
  const bundle = reg.bundle;
  const answer =
    bundle === null || x.code === null
      ? ({
          ran: false,
          why: "threw",
          message: "couldn't run: no register.ts is registered",
          ms: 0,
        } as const)
      : await leafJudge(x.leaf.hooks, {
          key: x.leaf.key,
          bundle,
          code: x.code,
          input: { pusher: x.pusher, refs: toRun },
        });
  if (!answer.ran) {
    const why =
      answer.why === "timeout"
        ? `timed out after ${String(HOOKS_WALL_MS / 1000)} s`
        : answer.message;
    for (const r of toRun) {
      for (const i of r.hooks)
        runs.push(
          run(
            r,
            reg.hooks[i]?.name ?? "",
            answer.why === "timeout" ? "timeout" : "threw",
            why,
            answer.ms,
          ),
        );
      refuse(r.ref, {
        refuse: `the hooks ${why}. An admin can push a fix to .githost/ on its own, or push with -o ${SKIP_OPTION}=skip.`,
        by: MODULE,
      });
    }
    return verdict();
  }
  // Inside the isolate the clock stands still between I/O, so a hook can't time itself: every run
  // of this call records the call, isolate start included, as the leaf timed it.
  for (const r of toRun) {
    // Checked, never trusted: a refusal is a matched hook's, or register.ts's.
    const got = checkRef(
      answer.result,
      r.ref,
      r.hooks.flatMap((i) => reg.hooks[i]?.name ?? []),
      HOOKS_WALL_MS,
      r.builtin === null ? null : BUILTIN,
    );
    let v: HookVerdict =
      got === null
        ? { refuse: "the hooks gave no answer", by: MODULE }
        : got.verdict;
    // Wrapped, never bypassed: a built-in's refusal stands whatever the program's hooks answered,
    // and is said in githost's own words (never the sandbox's text under the built-in's name).
    if ((v === null || v.by === BUILTIN) && r.builtin !== null) v = r.builtin;
    for (const h of got?.runs ?? [])
      runs.push(
        run(
          r,
          h.hook,
          h.outcome,
          h.message,
          h.outcome === "not-reached" ? 0 : answer.ms,
        ),
      );
    lines.push(...(got?.logs ?? []).map((l) => `${MODULE}: ${l}`));
    if (v !== null) refuse(r.ref, v);
  }
  return verdict();
}

export type { JudgeInput, Leaf, Registered, Update };
export {
  engineHooksOf,
  judge,
  judged,
  keepComments,
  matchers,
  hearers,
  refMatches,
  register,
  specOf,
};
