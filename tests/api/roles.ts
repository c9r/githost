// A session's role (V11; apps/repo/src/record/record-guide.ts), against the real engine: a start
// with a role records its guide, read from the program's repository at its tip: the role's file,
// githost's own section, then CLAUDE.md with its `@` imports in place. A renew reads the current
// file; a role set mid-session is read then; a guide past 64 KB is cut, saying so; a missing role
// ends the start failed, and a missing program is refused. githost reads the guide after it answers
// (202 with `pending`, docs/api/runners.md "A session's role"), so each read waits for it.
import type { Helpers } from "./types.ts";

type Guide = {
  role: string;
  program: string;
  commit: string;
  files: string[];
  cut: boolean;
  text: string | null;
};
type S = {
  id: string;
  state: string;
  failed?: string | null;
  ended_why?: string | null;
  role?: string | null;
  guide?: Guide | null;
};

export async function run(t: Helpers): Promise<void> {
  const { check, ok, call, bearer, eq, R } = t;

  await check(
    "roles: a session's guide is its role, githost's section and the program's CLAUDE.md with its imports, at a commit",
    async () => {
      const ada = await t.mk("ro-ada", "user");
      // ada's agent: `ada…/ro-lead-…` (scoped agents).
      const lead = `${ada.name}/ro-lead-${R}`;
      await ok("POST", "/api/v3/user/agents", {
        auth: bearer(ada),
        body: { name: `ro-lead-${R}` },
      });
      const name = `ro-${R}`;
      const program = await t.mkRepo(name, {
        writers: [ada.name],
        readers: [lead],
      });
      const files = async (
        tip: string | null,
        edits: { path: string; content: string }[],
      ) =>
        (
          await ok<{ commit: { sha: string } }>(
            "POST",
            `/api/v3/repos/${program}/files`,
            {
              auth: bearer(ada),
              body: { branch: "main", expect: tip, message: "Roles", edits },
            },
          )
        ).commit.sha;
      const first = await files(null, [
        { path: "roles/lead.md", content: "# Lead\n\nYou lead.\n" },
        { path: "roles/worker.md", content: "# Worker\n\nYou build.\n" },
        { path: "CLAUDE.md", content: "@CHARTER.md\n\n# The program\n" },
        { path: "CHARTER.md", content: "# Charter\n\nBuild a host.\n" },
      ]);
      const runner = await ok<{ id: string; token: string }>(
        "POST",
        "/api/v3/user/runners",
        { auth: bearer(ada), body: { name: `ro-${R}`, capacity: 1 } },
      );

      const read = async () =>
        (
          await ok<{ sessions: S[] }>(
            "GET",
            `/api/v3/users/${encodeURIComponent(lead)}/sessions?per_page=1`,
            { auth: bearer(ada) },
          )
        ).sessions[0]!;
      /** The newest session once githost has done what was pending for it. */
      const settled = async (what: string, done: (s: S) => boolean) => {
        let s = await read();
        for (let i = 0; i < 80 && !done(s); i++) {
          await new Promise((res) => setTimeout(res, 250));
          s = await read();
        }
        t.expect(done(s), `${what}: ${JSON.stringify(s).slice(0, 400)}`);
        return s;
      };
      /** The runner's next job, once the start has queued it. */
      const takeJob = async () => {
        for (let i = 0; i < 40; i++) {
          const j = (
            await ok<{ job: { id: string } | null }>(
              "POST",
              "/api/runner/jobs/take",
              { auth: bearer(runner), body: { wait: 0 } },
            )
          ).job;
          if (j !== null) return j;
          await new Promise((res) => setTimeout(res, 250));
        }
        throw new Error("no job for the runner");
      };

      // No such role: the start answers, then ends failed, naming the file.
      const none = await call(
        "POST",
        `/api/v3/users/${encodeURIComponent(lead)}/sessions`,
        {
          auth: bearer(ada),
          body: { runner: runner.id, role: "nobody", program },
        },
      );
      eq(none.status, 202, `a missing role starts (${none.text})`);
      const failed = await settled(
        "a missing role ends the start failed",
        (s) => s.state === "ended" && s.failed !== null,
      );
      t.expect(
        /roles\/nobody\.md/.test(`${failed.failed} ${failed.ended_why}`),
        `names the file: ${JSON.stringify([failed.failed, failed.ended_why])}`,
      );
      // Refused when asked: a role with no program to read it from.
      const orphan = await call(
        "POST",
        `/api/v3/users/${encodeURIComponent(lead)}/sessions`,
        {
          auth: bearer(ada),
          body: { runner: runner.id, role: "lead" },
        },
      );
      eq(orphan.status, 422, "a role with no program");

      const started = await ok<S>(
        "POST",
        `/api/v3/users/${encodeURIComponent(lead)}/sessions`,
        {
          auth: bearer(ada),
          body: { runner: runner.id, role: "lead", program },
        },
      );
      let s = await settled(
        "the guide read",
        (x) => x.id === started.id && x.role === "lead" && x.guide != null,
      );
      eq(s.id, started.id, "the live session");
      eq(s.role, "lead", "its role");
      const g = s.guide!;
      eq(
        [g.program, g.commit, g.files, g.cut],
        [program, first, ["roles/lead.md", "CLAUDE.md", "CHARTER.md"], false],
        "read at the tip, from these files",
      );
      const text = g.text ?? "";
      const at = (x: string) => text.indexOf(x);
      t.expect(
        at("You lead.") >= 0 &&
          at("You lead.") < at("# Working on githost") &&
          at("# Working on githost") < at("Build a host.") &&
          at("Build a host.") < at("# The program"),
        `role, githost's section, then CLAUDE.md with its import in place: ${text.slice(0, 400)}`,
      );
      t.expect(!text.includes("@CHARTER.md"), "the import line is replaced");

      // Its runner starts it; then the role's file changes, and a renew reads it as it is now.
      const job = await takeJob();
      await ok("POST", `/api/runner/jobs/${job.id}/ack`, {
        auth: bearer(runner),
        body: { ok: true },
      });
      const second = await files(first, [
        {
          path: "roles/lead.md",
          content: "# Lead\n\nYou lead, now with care.\n",
        },
      ]);
      const renewed = await ok<S>(
        "POST",
        `/api/v3/users/${encodeURIComponent(lead)}/sessions/${started.id}/renew`,
        { auth: bearer(ada), body: {} },
      );
      s = await settled(
        "the renewal's guide read",
        (x) => x.id === renewed.id && x.guide?.commit === second,
      );
      eq(s.id, renewed.id, "the renewed session");
      eq([s.role, s.guide?.commit], ["lead", second], "its role, read again");
      t.expect(
        (s.guide?.text ?? "").includes("now with care"),
        "the current file",
      );

      // Set mid-session, the goal's way.
      const job2 = await takeJob();
      await ok("POST", `/api/runner/jobs/${job2.id}/ack`, {
        auth: bearer(runner),
        body: { ok: true },
      });
      await ok<S>(
        "PATCH",
        `/api/v3/users/${encodeURIComponent(lead)}/sessions/${renewed.id}`,
        { auth: bearer(ada), body: { role: "worker" } },
      );
      const set = await settled(
        "the new role's guide read",
        (x) => x.role === "worker" && x.guide?.role === "worker",
      );
      eq(set.role, "worker", "set anew");
      t.expect((set.guide?.text ?? "").includes("You build."), "its guide");

      // Past 64 KB, cut on a line, saying so at the cut.
      await files(second, [
        {
          path: "roles/big.md",
          content: `${"A line of the role, long enough to fill.\n".repeat(2000)}`,
        },
      ]);
      await ok<S>(
        "PATCH",
        `/api/v3/users/${encodeURIComponent(lead)}/sessions/${renewed.id}`,
        { auth: bearer(ada), body: { role: "big" } },
      );
      const big = await settled(
        "the big role's guide read",
        (x) => x.role === "big" && x.guide?.role === "big",
      );
      const bt = big.guide?.text ?? "";
      eq(big.guide?.cut, true, "cut");
      t.expect(
        new TextEncoder().encode(bt).length <= 64 * 1024,
        "within 64 KB",
      );
      t.expect(/this guide was cut at 64 KB/.test(bt), "says so at the cut");
    },
  );
}
