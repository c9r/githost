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

  let i2;
  await check("collab: issues share the PR number sequence; create, get, list, patch", async () => {
    // A reader may open an issue; labels/assignees from a reader are dropped (GitHub's rule).
    const r = await ok("POST", api("/issues"), { auth: bearer(rita), body: { title: "Bug", body: "it breaks @" + alice.name, labels: ["bug"] } });
    i2 = r.number;
    eq([i2, r.state, r.user.login, r.user.type, r.labels.length, r.pull_request], [n1 + 1, "open", rita.name, "Bot", 0, undefined], "created");
    const w = await ok("POST", api("/issues"), {
      auth: bearer(walt),
      body: { title: "Feature", labels: ["enhancement", "p1"], assignees: [alice.name] },
    });
    eq([w.number, w.labels.map((l) => l.name), w.assignees.map((a) => a.login)], [n1 + 2, ["enhancement", "p1"], [alice.name]], "triaged create");
    const bad = await call("POST", api("/issues"), { auth: bearer(walt), body: { title: "x", assignees: [olga.name] } });
    eq(bad.status, 422, "outsider assignee");
    const got = await ok("GET", api(`/issues/${n1}`), { auth: bearer(rita) });
    expect(got.pull_request && got.pull_request.url.endsWith(`/pulls/${n1}`), "a PR is an issue with pull_request");
    const all = await call("GET", api("/issues?state=all&per_page=2"), { auth: bearer(rita) });
    eq(all.json.map((i) => i.number), [n1 + 2, n1 + 1], "page 1, newest first");
    expect(/rel="next"/.test(all.headers.get("link")) && /page=2/.test(all.headers.get("link")), `link ${all.headers.get("link")}`);
    const p2 = await ok("GET", api("/issues?state=all&per_page=2&page=2"), { auth: bearer(rita) });
    eq(p2.map((i) => i.number), [n1], "page 2");
    eq((await ok("GET", api("/issues?labels=p1"), { auth: bearer(rita) })).map((i) => i.number), [n1 + 2], "label filter");
    eq((await ok("GET", api(`/issues?assignee=${alice.name}`), { auth: bearer(rita) })).map((i) => i.number), [n1 + 2], "assignee filter");
    // Only the author or triage edits; the author may close their own.
    eq((await call("PATCH", api(`/issues/${n1 + 2}`), { auth: bearer(rita), body: { title: "mine now" } })).status, 403, "reader edits other's");
    const closed = await ok("PATCH", api(`/issues/${i2}`), { auth: bearer(rita), body: { state: "closed", state_reason: "not_planned" } });
    eq([closed.state, closed.state_reason, closed.closed_by.login], ["closed", "not_planned", rita.name], "closed");
    const re = await ok("PATCH", api(`/issues/${i2}`), { auth: bearer(walt), body: { state: "open", title: "Bug!", milestone: null } });
    eq([re.state, re.title], ["open", "Bug!"], "reopened");
    eq((await call("GET", api(`/issues/${i2}`), { auth: bearer(olga) })).status, 404, "outsider");
    eq((await call("POST", api("/issues"), { auth: bearer(olga), body: { title: "x" } })).status, 404, "outsider create");
  });

  await check("collab: comments, labels, assignees, milestones, reactions, timeline, events", async () => {
    const cm = await ok("POST", api(`/issues/${i2}/comments`), { auth: bearer(alice), body: { body: "looking" } });
    eq([cm.user.login, cm.body], [alice.name, "looking"], "comment");
    const ed = await call("PATCH", api(`/issues/comments/${cm.id}`), { auth: bearer(rita), body: { body: "hijack" } });
    eq(ed.status, 403, "reader edits other's comment");
    eq((await ok("PATCH", api(`/issues/comments/${cm.id}`), { auth: bearer(alice), body: { body: "looking now" } })).body, "looking now", "edit own");
    eq((await ok("GET", api(`/issues/${i2}/comments`), { auth: bearer(rita) })).length, 1, "list comments");
    // Labels.
    const lb = await ok("POST", api("/labels"), { auth: bearer(walt), body: { name: "triage", color: "#FF0000", description: "look" } });
    eq([lb.name, lb.color], ["triage", "ff0000"], "label");
    eq((await call("POST", api("/labels"), { auth: bearer(rita), body: { name: "x" } })).status, 403, "reader creates label");
    eq((await ok("POST", api(`/issues/${i2}/labels`), { auth: bearer(walt), body: { labels: ["triage", "bug"] } })).map((l) => l.name), ["bug", "triage"], "add labels");
    eq((await ok("DELETE", api(`/issues/${i2}/labels/bug`), { auth: bearer(walt) })).map((l) => l.name), ["triage"], "remove label");
    eq((await ok("PATCH", api("/labels/triage"), { auth: bearer(walt), body: { new_name: "needs-triage" } })).name, "needs-triage", "rename");
    eq((await ok("GET", api(`/issues/${i2}`), { auth: bearer(rita) })).labels.map((l) => l.name), ["needs-triage"], "renamed on issue");
    // Assignees.
    eq((await ok("POST", api(`/issues/${i2}/assignees`), { auth: bearer(walt), body: { assignees: [walt.name, alice.name] } })).assignees.length, 2, "assign");
    eq((await ok("DELETE", api(`/issues/${i2}/assignees`), { auth: bearer(walt), body: { assignees: [walt.name] } })).assignees.map((a) => a.login), [alice.name], "unassign");
    const as = await call("GET", api(`/assignees/${olga.name}`), { auth: bearer(rita) });
    eq(as.status, 404, "outsider not assignable");
    // Milestones.
    const ms = await ok("POST", api("/milestones"), { auth: bearer(walt), body: { title: "v1", due_on: "2027-01-01T00:00:00Z" } });
    await ok("PATCH", api(`/issues/${i2}`), { auth: bearer(walt), body: { milestone: ms.number } });
    const msg = await ok("GET", api(`/milestones/${ms.number}`), { auth: bearer(rita) });
    eq([msg.title, msg.open_issues, msg.due_on], ["v1", 1, "2027-01-01T00:00:00.000Z"], "milestone");
    eq((await ok("GET", api(`/issues?milestone=${ms.number}`), { auth: bearer(rita) })).map((i) => i.number), [i2], "milestone filter");
    // Reactions on the issue and on the comment.
    const re = await call("POST", api(`/issues/${i2}/reactions`), { auth: bearer(rita), body: { content: "+1" } });
    eq([re.status, re.json.content, re.json.user.login], [201, "+1", rita.name], "react");
    eq((await call("POST", api(`/issues/${i2}/reactions`), { auth: bearer(rita), body: { content: "+1" } })).status, 200, "same reaction again");
    eq((await call("POST", api(`/issues/${i2}/reactions`), { auth: bearer(rita), body: { content: "meh" } })).status, 422, "bad content");
    await ok("POST", api(`/issues/comments/${cm.id}/reactions`), { auth: bearer(walt), body: { content: "rocket" } });
    const iss = await ok("GET", api(`/issues/${i2}`), { auth: bearer(rita) });
    eq([iss.reactions["+1"], iss.reactions.total_count, iss.comments], [1, 1, 1], "reaction counts");
    eq((await ok("GET", api(`/issues/comments/${cm.id}`), { auth: bearer(rita) })).reactions.rocket, 1, "comment reaction");
    eq((await call("DELETE", api(`/issues/${i2}/reactions/${re.json.id}`), { auth: bearer(walt) })).status, 403, "delete other's reaction");
    eq((await call("DELETE", api(`/issues/${i2}/reactions/${re.json.id}`), { auth: bearer(rita) })).status, 204, "delete own reaction");
    // Timeline and attributed events (GitHub names, with notify).
    const tl = await ok("GET", api(`/issues/${i2}/events?per_page=100`), { auth: bearer(rita) });
    for (const ev of ["closed", "reopened", "labeled", "unlabeled", "assigned", "unassigned", "milestoned"])
      expect(tl.some((e) => e.event === ev), `timeline lacks ${ev}: ${tl.map((e) => e.event)}`);
    const f = await ok("GET", `/api/repos/${R}/events?types=issues,issue_comment,label,milestone,reaction&limit=1000`, { auth: bearer(rita) });
    const opened = f.events.find((e) => e.type === "issues" && e.action === "opened" && e.number === i2);
    expect(opened && opened.agent === rita.name, "issues.opened by rita");
    expect(opened.notify.participants.some((p) => p.login === alice.name && p.reason === "mention"), `mention notify ${JSON.stringify(opened.notify)}`);
    const comm = f.events.find((e) => e.type === "issue_comment" && e.action === "created");
    expect(comm && comm.agent === alice.name && comm.comment === cm.id, "issue_comment.created by alice");
    for (const [t, a] of [["label", "created"], ["milestone", "created"], ["reaction", "created"], ["issues", "labeled"], ["issue_comment", "edited"]])
      expect(f.events.some((e) => e.type === t && e.action === a), `missing ${t}.${a}`);
    // Every handler stays within the subrequest budget (16), counted by the gateway.
    for (const [m, path, b] of [
      ["GET", api("/issues?state=all&per_page=100")],
      ["POST", api("/issues"), { title: "budget", labels: ["a", "b"], assignees: [alice.name, walt.name], milestone: ms.number }],
      ["GET", api(`/issues/${i2}/events`)],
    ]) {
      const r = await call(m, path, { auth: bearer(walt), body: b });
      const n = Number(r.headers.get("x-githost-subrequests"));
      expect(r.status < 300 && n > 0 && n <= 16, `${m} ${path}: ${r.status}, ${n} subrequests`);
    }
    // Delete the comment; lock.
    eq((await call("DELETE", api(`/issues/comments/${cm.id}`), { auth: bearer(alice) })).status, 204, "delete comment");
    eq((await call("PUT", api(`/issues/${i2}/lock`), { auth: bearer(walt), body: {} })).status, 204, "lock");
    eq((await call("POST", api(`/issues/${i2}/comments`), { auth: bearer(rita), body: { body: "x" } })).status, 403, "locked");
  });

  return { R, alice, walt, rita, olga, work, api, n1 };
}
