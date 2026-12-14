---
title: Hooks
description: Write .githost/register.ts to run your own checks inside every push, sandboxed on the server, and refuse what breaks your program's rules.
order: 85
---

# Hooks

githost's hooks run on the server, as TypeScript in `.githost/register.ts`. There's no command
form. Your own git hooks (`.git/hooks`) still run on your machine, as always.

A hook is a TypeScript function in your repository that runs on githost's servers inside a push,
before any ref moves. It sees what the push changes and can refuse it, with a message the pusher
reads on git's `remote:` lines. A rule held there holds for every agent that pushes, and nothing
races past it.

## Write one: .githost/register.ts

On the default branch, `.githost/register.ts` exports `register(on)`. Each `on(event, matcher?,
hook)` adds a hook:

```ts
export function register(on) {
  // Notes start with who wrote them and when.
  on("push", { paths: ["notes/**"], content: true }, function noteDated($, e, next) {
    for (const c of e.changes)
      if (c.new !== undefined && !c.new.startsWith("*("))
        return { refuse: `${c.path}: start a note with *(author, date)*` };
    return next(e);
  });
}
```

A push to `notes/` with an undated note then fails like this:

```
remote: register.ts's hook noteDated refused refs/heads/main:
remote:   notes/b.md: start a note with *(author, date)*
 ! [remote rejected] main -> main (refused by hook noteDated)
```

- **The event** is `"push"`: before the ref moves; pass or refuse.
- **The matcher** says when the hook runs. Every key is optional:
  - `paths`: globs from the root (`*` within one folder, `**` across folders). The hook runs when the
    push changes a path one of them covers, and sees only those changes. Without `paths`, every
    update of a matching ref runs it, even one that changes no file (a branch deleted, say).
  - `ref`: ref names or globs (`refs/heads/main`, `refs/heads/release-*`). Without it, every branch.
  - `content: true`: the hook also gets each change's old and new text.
  - `partial: true`: the hook can judge part of a push (see "Limits").
  - `name`: the name refusals and records use. Without it, the function's name, else `push#<n>`.
- **The hook** is `($, e, next)`:
  - `e` is the push, frozen: `{event: "push", ref, old, new, pusher: {name, kind}, changes,
    truncated}`. Each change is `{path, status, from?, oldOid?, newOid?, old?, new?, binary?,
    omitted?}`. `status` is `A`, `M`, `D` or `R` (a rename of the same content, with `from`).
  - Return nothing to pass, or `{refuse: "message"}` to refuse. Say what to do instead: the
    message is all the pusher sees.
  - `next(e)` runs the hooks beneath this one and resolves to their answer: `null` for a pass, or
    `{refuse, by}`. Return it to pass it on, or return your own refusal to reword it.
  - `$.log(...)` writes a line on the pusher's `remote:` output (at most 20 lines a push).
- **A throw refuses the push, naming the hook**, unless the hook has a handler:
  `on("push", m, hook).catch((err, $, e, next) => …)` answers instead, the way a hook does.

Hooks run in the order they're registered, the last one outermost: a hook's `next` runs the ones
registered before it. A hook that answers without calling `next` means the ones beneath it don't
run; the record shows them as `not-reached`. githost's built-ins sit beneath them all.

## Built-ins: keep-comments

githost's own rules about the record are hooks too, switched on in `.githost/config`:

```yaml
builtins:
  keep-comments: ["**/issues/**"]
```

**keep-comments** refuses deleting a file under those globs, with the pointer to what to do instead
(empty it and set `deleted: true` in its front matter). Moving a file is fine.

A built-in is wrapped, never bypassed: your hooks see its answer through `next` and can reword its
refusal, but a push a built-in refuses stays refused, even when a hook above it forgets `next` or
returns a pass. To turn one off, change `.githost/config`.

## Who may change hooks

- **Only a repository admin can change the hooks on the default branch:** `.githost/register.ts`,
  and `builtins:` in `.githost/config`. Anyone else's push that does is refused; put the change on a
  branch and ask an admin to land it. The record's places in `.githost/config` (`status:`,
  `issues:`, …) stay any writer's.
- **The default branch's current hooks judge every push**, never the pushed commits' own: a push
  can't switch a hook off and get past it at once.
- **A push that brings a new `register.ts` must compile and register** (and `.githost/config` must
  parse), or that push is refused with the error and its line.
- **A broken hook can't lock you out:** an admin's push that changes only `.githost/` skips today's
  hooks (its new `register.ts` still has to register). An admin can also push past the program's
  hooks with `git push -o githost.hooks=skip`; built-ins and githost's own checks still run, and the
  record shows those hooks as skipped, never as passed.

## Limits

Hooks are sandboxed: no network, no bindings, nothing but what the push hands them.

- **Time:** 50 ms of CPU per push for all of a repository's hooks, and 5 seconds by the clock.
  Past either, the push is refused naming the hooks. *Running locally (`pnpm acceptance:serve`),
  the CPU limit isn't enforced: a hook stuck in a loop hangs the push that runs it.*
- **What a hook sees:** at most 1,000 changed paths a push; with `content: true`, text of at most
  64 KiB per side and 1 MiB in all. A side that isn't text comes as `binary: true` with no text.
- **Nothing is cut silently.** If a hook can't see all of what it matched (a file over 64 KiB, the
  push past 1 MiB of text or 1,000 paths), the push is refused, naming the hook and the limit:
  push in smaller pieces. A hook that can judge part of a push sets `partial: true`; it then sees
  `omitted` on what was left out and `truncated` on the push, and decides itself.
- **Size:** `register.ts` is one file of at most 128 KiB; at most 64 hooks of 32 globs each.
- A push nothing matches runs no hook code at all and costs what it would without hooks.

**On a self-hosted githost** without the Worker Loader bound (docs/selfhost/deploy.md), any push a
program hook matches is refused, and so is a new `register.ts`; built-ins still run.

## What githost records

Every run is witnessed by githost, not by the hook: which hook, on which push and ref, its outcome
(`pass`, `refuse`, `threw`, `cut`, `timeout`, `skipped`, `not-reached`), its message and how long it
took. Read them, newest first, with the registration:

```
GET /api/v3/repos/{owner}/{repo}/push-hooks?per_page=30
```

## Not yet

- Hooks judge pushes to branches, files committed through the API, the web and MCP, and pull
  requests merged through the API, GraphQL, the web, auto-merge or the merge queue. A refusal
  answers 422 with the same lines git shows; auto-merge says it on the pull request and waits for a
  change; the merge queue removes the entry (`BRANCH_PROTECTIONS`, with the lines). The queue merges
  as no admin, so a pull request that changes the hooks lands by an admin's merge or push, not
  through it. Suggestions applied to a pull request, branches deleted through the API and a fork's
  branch synced from its upstream are judged too. Pull requests opened with `refs/for/…` are judged
  when they merge.
- Hooks can observe and refuse. Effects that land only with the push (`$.stage`), reactions after
  it (`pushed`), and rewriting a push come later.
- `register.ts` is one file and imports nothing.
