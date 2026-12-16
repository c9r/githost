// The owner's acceptance interface (charter, "Acceptance"), pinned: paths, auth, bodies and
// status codes of its three endpoints, and that the URL it returns clones and pushes. Anything
// routed in front of it (index.ts) must leave every assertion here as it is. Run from run.ts.
import { join } from "node:path";
import type { Helpers } from "./types.ts";

const ZERO = "0".repeat(40);

interface Acct {
  name: string;
  token: string;
}

export async function acceptanceChecks(h: Helpers) {
  const { BASE, TOKEN, ACCEPTANCE_TOKEN, call, check, eq, git, sh, tmp, R } = h;
  const expect: Helpers["expect"] = h.expect;
  const admin = `Bearer ${ACCEPTANCE_TOKEN}`;
  const n = (s: string) => `acc-${s}-${R}`;
  let writer: Acct, reader: Acct, outsider: Acct, repoUrl: string;
  const repo = n("pin");

  await check(
    "acceptance: POST /acceptance/agents: 201 {name, token}; 400, 409; 401 without the admin token",
    async () => {
      const r = await call<Acct>("POST", "/acceptance/agents", {
        auth: admin,
        body: { name: n("w") },
      });
      eq(r.status, 201, "create");
      eq(Object.keys(r.json).sort(), ["name", "token"], "body keys");
      eq(r.json.name, n("w"), "name");
      expect(
        typeof r.json.token === "string" && r.json.token.length > 20,
        `token ${r.json.token}`,
      );
      writer = r.json;
      reader = (
        await call<Acct>("POST", "/acceptance/agents", {
          auth: admin,
          body: { name: n("r") },
        })
      ).json;
      outsider = (
        await call<Acct>("POST", "/acceptance/agents", {
          auth: admin,
          body: { name: n("o") },
        })
      ).json;
      const dup = await call("POST", "/acceptance/agents", {
        auth: admin,
        body: { name: n("w") },
      });
      eq([dup.status, dup.json], [409, { error: "agent exists" }], "duplicate");
      for (const body of [
        {},
        { name: "" },
        { name: 7 },
        { name: "has space" },
      ]) {
        const bad = await call("POST", "/acceptance/agents", {
          auth: admin,
          body,
        });
        eq(
          [bad.status, bad.json],
          [400, { error: "invalid name" }],
          `bad ${JSON.stringify(body)}`,
        );
      }
      for (const auth of [
        null,
        `Bearer ${writer.token}`,
        `Basic ${btoa(`${writer.name}:${writer.token}`)}`,
        "Bearer wrong",
        `Bearer ${TOKEN}`, // the site administrator's token opens nothing here
      ]) {
        const u = await call("POST", "/acceptance/agents", {
          auth,
          body: { name: n("x") },
        });
        eq(
          [u.status, u.json],
          [401, { error: "unauthorized" }],
          `auth ${auth !== null ? auth.split(" ")[0] : "none"}`,
        );
      }
    },
  );

  await check(
    "acceptance: POST /acceptance/repos: 201 {url} at /<name>.git; 400, 409; 401 without the admin token",
    async () => {
      const r = await call<{ url: string }>("POST", "/acceptance/repos", {
        auth: admin,
        body: { name: repo, writers: [writer.name], readers: [reader.name] },
      });
      eq(r.status, 201, "create");
      // The system serves a repository at /<owner>/<name>.git only (parity G-6), so the URL names the org.
      eq(r.json, { url: `${BASE}/acceptance/${repo}.git` }, "body");
      repoUrl = r.json.url;
      const dup = await call("POST", "/acceptance/repos", {
        auth: admin,
        body: { name: repo, writers: [], readers: [] },
      });
      eq([dup.status, dup.json], [409, { error: "repo exists" }], "duplicate");
      for (const body of [{}, { name: "bad name" }, { name: 3 }]) {
        const bad = await call("POST", "/acceptance/repos", {
          auth: admin,
          body,
        });
        eq(
          [bad.status, bad.json],
          [400, { error: "invalid name" }],
          `bad ${JSON.stringify(body)}`,
        );
      }
      const lists = await call("POST", "/acceptance/repos", {
        auth: admin,
        body: { name: n("lists"), writers: "x" },
      });
      eq(
        [lists.status, lists.json],
        [400, { error: "writers and readers must be lists of names" }],
        "lists",
      );
      for (const auth of [
        null,
        `Bearer ${writer.token}`,
        "Bearer wrong",
        `Bearer ${TOKEN}`,
      ]) {
        const u = await call("POST", "/acceptance/repos", {
          auth,
          body: { name: n("y") },
        });
        eq(
          [u.status, u.json],
          [401, { error: "unauthorized" }],
          `auth ${auth !== null ? auth.split(" ")[0] : "none"}`,
        );
      }
    },
  );

  await check(
    "acceptance: the returned URL clones and pushes; readers and outsiders are refused; the log attributes it",
    async () => {
      const u = new URL(repoUrl);
      const as = (a: Acct) =>
        `${u.protocol}//${a.name}:${encodeURIComponent(a.token)}@${u.host}${u.pathname}`;
      const w = join(tmp, `acc-w-${R}`);
      await git(tmp, "clone", "-q", as(writer), w);
      await sh(
        "sh",
        [
          "-c",
          "echo pinned > pin.txt && git add pin.txt && git commit -qm pin",
        ],
        w,
      );
      await git(w, "push", "-q", "origin", "HEAD:refs/heads/main");
      const head = await git(w, "rev-parse", "HEAD");
      const rd = join(tmp, `acc-r-${R}`);
      await git(tmp, "clone", "-q", as(reader), rd);
      eq(await git(rd, "rev-parse", "HEAD"), head, "reader clone");
      await sh(
        "sh",
        ["-c", "echo no > no.txt && git add no.txt && git commit -qm no"],
        rd,
      );
      expect(
        (await sh("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], rd))
          .code !== 0,
        "reader push refused",
      );
      expect(
        (
          await sh(
            "git",
            ["clone", "-q", as(outsider), join(tmp, `acc-o-${R}`)],
            tmp,
          )
        ).code !== 0,
        "outsider clone refused",
      );
      const log = await call("GET", `/acceptance/repos/${repo}/log`, {
        auth: admin,
      });
      eq(log.status, 200, "log");
      eq(
        log.json,
        [{ agent: writer.name, ref: "refs/heads/main", old: ZERO, new: head }],
        "log body",
      );
    },
  );

  await check(
    "acceptance: GET /acceptance/repos/<name>/log: 404 for an unknown repository; 401 without the admin token",
    async () => {
      const missing = await call("GET", `/acceptance/repos/${n("none")}/log`, {
        auth: admin,
      });
      eq(
        [missing.status, missing.json],
        [404, { error: "not found" }],
        "unknown",
      );
      for (const auth of [
        null,
        `Bearer ${writer.token}`,
        `Basic ${btoa(`${writer.name}:${writer.token}`)}`,
        `Bearer ${TOKEN}`,
      ]) {
        const u = await call("GET", `/acceptance/repos/${repo}/log`, { auth });
        eq(
          [u.status, u.json],
          [401, { error: "unauthorized" }],
          `auth ${auth !== null ? auth.split(" ")[0] : "none"}`,
        );
      }
    },
  );
}
