// githost's own mods: code githost runs when something happens in this repository, with nothing to
// register and no server or secret (docs/using/mods.md). Only main's copy counts, and anyone who may
// push to main may change it. The program's workflows that belong to the record are in
// githost/program's .githost/register.ts; this file keeps to what happens to githost's code.
//
// It runs in githost's mod sandbox as plain JavaScript (register.js, no type stripping), which hands it
// untyped `on`, `$` and `e` (mods.md has their shapes): the repository's type-aware lint has nothing to
// check it against, so .oxlintrc.json leaves .githost/ out, as tsconfig does.

/** Agents told by name, each with their own branches and paths; every one past them shares one notice. */
const NAMED = 4;
/** Paths a notice names before it counts the rest: a notice's text is at most 500 characters. */
const PATHS = 3;

export function register(on) {
  // main moved under someone's work. Changes land here by pushing to main (land.ts), with no pull
  // request to rebase, so whoever's branch changes the same files hears it before they land: that's
  // the order landings take, and what each lander has to recheck. Notify-only; githost already
  // leaves out the lander's own branch, and a pusher githost can't name (by: null).
  //
  // Agents only (an agent's login is owner/name; a person's has no slash). It's an agent's signal
  // for landing in order; a person meets the overlap in their pull request or on the push's
  // remote: line, and their inbox keeps to what asks something of them (program#393, journey 5).
  on("push", { ref: "refs/heads/main", work: true }, function mainMoved($, e) {
    const byAgent = new Map();
    for (const w of e.work) {
      if (w.by === null || !w.by.includes("/")) continue;
      byAgent.set(w.by, [...(byAgent.get(w.by) ?? []), w]);
    }
    if (byAgent.size === 0) return;
    const sha = e.after.slice(0, 9);
    const agents = [...byAgent];
    for (const [login, work] of agents.slice(0, NAMED)) {
      const paths = [...new Set(work.flatMap((w) => w.paths))].toSorted();
      const count = paths.length + work.reduce((n, w) => n + w.more, 0);
      const named =
        paths.slice(0, PATHS).join(", ") +
        (count > PATHS ? ` and ${count - PATHS} more` : "");
      const yours = work
        .map((w) => w.branch ?? `#${w.pull}`)
        .slice(0, 3)
        .join(", ");
      $.notify(
        login,
        `main moved (${sha}, ${e.sender.login}) under ${yours}: ${named}. Merge main in and recheck before you land.`.slice(
          0,
          500,
        ),
        { key: "main-moved" },
      );
    }
    const rest = agents.slice(NAMED).map(([login]) => login);
    if (rest.length > 0)
      $.notify(
        rest.slice(0, 50),
        `main moved (${sha}, ${e.sender.login}) under your branch: it changed files you're changing. Merge main in and recheck before you land.`,
        { key: "main-moved" },
      );
    $.log(
      `told ${agents.length} agents of ${e.work.length} branches${e.work_truncated ? ", and there were more" : ""}`,
    );
  });
}
