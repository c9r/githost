// Issues and pull requests (docs/API.md "Issues" and "Pull requests"), run by tests/api/run.mjs.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function collab(t) {
  const { check, ok, call, git, expect, eq, bearer, remote, mk, tmp } = t;
  const R = `${t.R}-c`;
  const alice = await mk("calice"); // writer
  const walt = await mk("cwalt"); // writer
  const rita = await mk("crita"); // reader
  const olga = await mk("colga"); // outsider
  await ok("POST", "/api/repos", { body: { name: R, writers: [alice.name, walt.name], readers: [rita.name], protected: ["main"] } });
  const work = join(tmp, "collab");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  const c1 = await git(work, "rev-parse", "HEAD");
  const api = (p) => `/api/repos/${R}${p}`;

  let n1;
  await check("collab: a refs/for push is a pull request; refs/pull/<n>/head is advertised", async () => {
    await git(work, "push", "-q", "-o", "title=Seed", remote(R, alice), "HEAD:refs/for/main");
    const [rv] = await ok("GET", api("/reviews"), { auth: bearer(rita) });
    n1 = rv.id;
    eq(rv.waitingOn, { kind: "reviewers", logins: [] }, "waitingOn");
    const ls = await git(work, "ls-remote", remote(R, rita));
    expect(ls.includes(`${c1}\trefs/pull/${n1}/head`) && ls.includes(`${c1}\trefs/reviews/${n1}`), `ls-remote: ${ls}`);
    await ok("POST", api(`/reviews/${n1}/verdicts`), { auth: bearer(walt), body: { verdict: "reject", body: "no" } });
    const r2 = await ok("GET", api(`/reviews/${n1}`), { auth: bearer(rita) });
    eq(r2.waitingOn, { kind: "author", logins: [alice.name] }, "waitingOn after reject");
    await ok("POST", api(`/reviews/${n1}/verdicts`), { auth: bearer(walt), body: { verdict: "approve" } });
    const r3 = await ok("GET", api(`/reviews/${n1}`), { auth: bearer(rita) });
    eq(r3.waitingOn, { kind: "merger", logins: [walt.name] }, "waitingOn after approve");
    // A re-push dismisses the approval: re-review on push.
    writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\nfour\n");
    await git(work, "commit", "-qam", "four");
    await git(work, "push", "-q", remote(R, alice), "HEAD:refs/for/main");
    const r4 = await ok("GET", api(`/reviews/${n1}`), { auth: bearer(rita) });
    eq([r4.state, r4.revision, r4.verdicts.length, r4.waitingOn.kind], ["open", 2, 2, "reviewers"], "after re-push");
    const m = await call("POST", api(`/reviews/${n1}/merge`), { auth: bearer(walt), body: {} });
    eq(m.status, 409, "merge after re-push");
    const o = await call("GET", api(`/reviews/${n1}`), { auth: bearer(olga) });
    eq(o.status, 404, "outsider");
  });

  return { R, alice, walt, rita, olga, work, api, n1 };
}
