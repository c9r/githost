import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

export async function run(t: Helpers) {
  const { call, git, bearer, remote, mk, tmp } = t;
  const R = `pb-${t.R}`;
  const al = await mk("pb-al");
  const rd = await mk("pb-rd");
  const wr = await mk("pb-wr");
  await t.mkRepo(R, { writers: [al.name, wr.name], readers: [rd.name] });
  const say = (k: string, v: unknown) =>
    console.log(`PROBE ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`.slice(0, 1500));
  const work = join(tmp, "pb");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, al), "main");
  // mention variants
  const V = `/api/v3/repos/acceptance/${R}`;
  const inbox = async (tag: string) => {
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      const l = (await call<any[]>("GET", "/api/v3/notifications?all=true", { auth: bearer(al) })).json;
      if (l.length) { say(tag, l.map((x: any) => [x.reason, x.subject.title])); return; }
    }
    say(tag, "none after 20s");
  };
  await call("POST", `${V}/issues`, { auth: bearer(rd), body: { title: "ReaderIssue", body: "it breaks @" + al.name } });
  await inbox("after reader issue body");
  await call("POST", `${V}/issues`, { auth: bearer(wr), body: { title: "WriterIssue", body: "it breaks @" + al.name } });
  await inbox("after writer issue body");
  const i3 = await call<any>("POST", `${V}/issues`, { auth: bearer(wr), body: { title: "Plain" } });
  await call("POST", `${V}/issues/${i3.json.number}/comments`, { auth: bearer(rd), body: { body: "cc @" + al.name } });
  await inbox("after reader comment");
  // fork pulls
  for (const [who, tag] of [[rd, "reader"], [wr, "writer"]] as const) {
    const name = `${R}-f${tag}`;
    const made = await call("POST", `/api/v3/repos/acceptance/${R}/forks`, { auth: bearer(who), body: { name } });
    say("fork " + tag, made.status);
    const fork = `acceptance-agents/${name}`;
    const fw = join(tmp, "pbf" + tag);
    await git(tmp, "clone", "-q", remote(fork, who), fw);
    await git(fw, "checkout", "-q", "-b", "fx");
    writeFileSync(join(fw, "f.txt"), "f\n");
    await git(fw, "add", ".");
    await git(fw, "commit", "-qm", "fork one");
    await git(fw, "push", "-q", remote(fork, who), "fx");
    const r = await call<any>("POST", `/api/v3/repos/acceptance/${R}/pulls`, {
      auth: bearer(who),
      body: { title: "f", head: "acceptance-agents:fx", base: "main", head_repo: fork },
    });
    say("pull " + tag, [r.status, r.json.number, r.json.author_association, r.json.head?.sha]);
    for (let i = 0; i < 4; i++) {
      await new Promise((x) => setTimeout(x, 2000));
      const ls = await t.sh("git", ["ls-remote", remote(R, al)], work);
      say("ls-remote " + tag, ls.stdout.split("\n").filter((l) => l.includes("pull")));
    }
    // fork the reader can't read
    const unread = await call("POST", `/api/v3/repos/acceptance/${R}/pulls`, {
      auth: bearer(al),
      body: { title: "f", head: "acceptance-agents:fx", base: "main", head_repo: fork },
    });
    say("pull by al from " + tag + " fork", [unread.status, unread.text]);
  }
}
