// The lists of Projects, used as people use them: an organization's, a person's and a repository's, from the
// pages they start on, by an owner, a member who can only read the repository, and someone outside.
// It starts its own githost and browser; pictures print as base64 lines starting `SHOT`.
//   node tests/ui/projects-lists-walk.ts
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { capture } from "./capture.ts";

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea", "tomas", "kit"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: new URL("../..", import.meta.url).pathname,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: `t${code}`,
    ADMIN_CLAIM: code,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  errs.push(l);
});
const ready = await new Promise<boolean>((r) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) r(true);
  });
  serve.on("exit", () => {
    r(false);
  });
});
if (!ready) {
  console.log(errs.slice(-30).join("\n"));
  process.exit(1);
}

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok   " : "FAIL "}${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};
const shots: string[] = [];
let chrome: Browser | undefined;
const open: Page[] = [];

interface Person {
  readonly token: string;
  readonly session: string;
}

async function call<T>(
  who: Person,
  method: string,
  path: string,
  body?: unknown,
  tries = 8,
): Promise<T> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${who.token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const t = await r.text();
  // Too much made in a minute: wait for the next one, as a person's script would be told to.
  if (r.status === 429 && tries > 0) {
    console.log(`note  429 at ${path}: waiting`);
    await new Promise((done) => setTimeout(done, 30_000));
    return call(who, method, path, body, tries - 1);
  }
  if (!r.ok)
    throw new Error(`${method} ${path} ${String(r.status)} ${t.slice(0, 300)}`);
  return (t === "" ? null : JSON.parse(t)) as T;
}

async function gql<T>(who: Person, query: string, i?: unknown): Promise<T> {
  const r = await call<{ data?: T; errors?: unknown }>(
    who,
    "POST",
    "/api/graphql",
    { query, variables: { i } },
  );
  if (r.errors !== undefined || r.data === undefined)
    throw new Error(`graphql ${JSON.stringify(r.errors)}`);
  return r.data;
}

try {
  const rhea = await claimFirstAdminSession(BASE, code, "rhea");
  const asAdmin: Person = { token: rhea.session, session: rhea.session };
  const person = async (login: string): Promise<Person> => {
    await call(asAdmin, "POST", "/api/v3/admin/users", { login });
    const { url } = await call<{ url: string }>(
      asAdmin,
      "POST",
      "/api/admin/signin/links",
      { login },
    );
    return signInByLink(BASE, url, login, login);
  };
  const tomas = await person("tomas");
  const kit = await person("kit");
  await call(rhea, "POST", "/api/orgs", { login: "tide" });
  for (const name of ["harbor", "charts"])
    await call(rhea, "POST", "/api/v3/orgs/tide/repos", {
      name,
      private: false,
      auto_init: true,
    });
  await call(rhea, "PATCH", "/api/v3/orgs/tide", {
    default_repository_permission: "read",
  }).catch((e: unknown) => {
    console.log(`note  base role: ${String(e).slice(0, 200)}`);
  });
  await call(rhea, "PUT", "/api/v3/orgs/tide/memberships/tomas", {
    role: "member",
  });
  for (let i = 0; i < 40; i++) {
    const joined = await call(
      tomas,
      "PATCH",
      "/api/v3/user/memberships/orgs/tide",
      { state: "active" },
    ).then(
      () => true,
      () => false,
    );
    if (joined) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  const b = (chrome = await chromium.launch({ channel: "chrome" }));
  const signedIn = async (who?: Person): Promise<Page> => {
    const ctx: BrowserContext = await b.newContext({
      viewport: { width: 1440, height: 900 },
    });
    if (who !== undefined)
      await ctx.addCookies([
        { name: "githost_session", value: who.session, url: BASE },
      ]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => {
      check("no script error", false, e.message);
    });
    open.push(page);
    return page;
  };
  const shot = async (page: Page, name: string, full = true): Promise<void> => {
    shots.push(`${name} ${(await capture(page, { full })).toString("base64")}`);
  };
  /** The page at `path` at both widths, light and dark; nothing wider than the window. */
  const look = async (page: Page, path: string, name: string) => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme });
        await page.goto(BASE + path);
        if (colorScheme === "light") {
          const wide = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          check(`${name} fits at ${String(width)}`, wide <= 0, wide);
        }
        await shot(page, `${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  /** One picture of something open on the page, at one width and scheme. */
  const peek = async (
    page: Page,
    path: string,
    name: string,
    width: number,
    colorScheme: "light" | "dark",
    press: (p: Page) => Promise<void>,
  ) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ colorScheme });
    await page.goto(BASE + path);
    await press(page);
    await page.waitForTimeout(400);
    await shot(page, name, false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const titles = (page: Page): Promise<string[]> =>
    page.locator(".lsheet .lr-title a").allInnerTexts();
  const at = (page: Page): string => {
    const u = new URL(page.url());
    return u.pathname + u.search;
  };
  const tab = (page: Page) =>
    page.getByRole("link", { name: /^Projects/ }).first();

  // The owner, from the first page: is there a way to the organization, and from it to its Projects?
  const own = await signedIn(rhea);
  await own.goto(`${BASE}/`);
  const toOrg = await own.locator('a[href="/tide"]').count();
  console.log(
    `note  links to the organization on the first page: ${String(toOrg)}`,
  );
  await shot(own, "home-1440-light", false);
  await own.goto(`${BASE}/tide`);
  await tab(own).click();
  await own.waitForURL(/\/orgs\/tide\/projects$/);
  check("an organization's profile opens its Projects", true, at(own));
  check(
    "with none, it says so and offers New project",
    (await own.getByText("tide has no projects yet").count()) === 1 &&
      (await own.getByRole("button", { name: "New project" }).count()) === 1,
  );
  await shot(own, "org-none-1440-light");
  const create = async (page: Page, title: string): Promise<string> => {
    await page
      .getByRole("button", { name: "New project", exact: true })
      .click();
    await page.fill("#np-title", title);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/\/projects\/\d+\/views\/\d+/);
    return new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
  };
  const first = await create(own, "Ferry season");
  check("New project opens the Project", true, first);
  const crumb = own.locator('a[href="/orgs/tide/projects"]').first();
  check("the Project links back to the list", (await crumb.count()) === 1);
  if ((await crumb.count()) === 1) await crumb.click();
  else await own.goto(`${BASE}/orgs/tide/projects`);
  await own.waitForURL(/\/orgs\/tide\/projects$/);
  check(
    "the new Project is listed",
    (await titles(own)).includes("Ferry season"),
  );

  // More of them, as a team would have: one closed, two public, the rest private.
  const { organization } = await gql<{ organization: { id: string } }>(
    rhea,
    'query{organization(login:"tide"){id}}',
  );
  const numbers = new Map<string, number>();
  for (const [title, shortDescription, isPublic, closed] of [
    ["Winter moorings", "Who lies where until the spring", false, true],
    ["Bug triage", "", false, false],
    ["Pilot guide", "Every page a visiting skipper reads first", true, false],
    ["Tide tables by text", "Alerts an hour before the turn", false, false],
    ["Berth booking", "From a phone, before the boat arrives", true, false],
  ] as const) {
    const made = await gql<{
      createProjectV2: { projectV2: { id: string; number: number } };
    }>(
      rhea,
      "mutation($i:CreateProjectV2Input!){createProjectV2(input:$i){projectV2{id number}}}",
      { ownerId: organization.id, title },
    );
    const p = made.createProjectV2.projectV2;
    numbers.set(title, p.number);
    await gql(
      rhea,
      "mutation($i:UpdateProjectV2Input!){updateProjectV2(input:$i){projectV2{id}}}",
      { projectId: p.id, shortDescription, public: isPublic, closed },
    );
  }
  const LIST = "/orgs/tide/projects";
  await own.goto(BASE + LIST);
  check(
    "what changed last is first",
    (await titles(own))[0] === "Berth booking",
    await titles(own),
  );
  await own.getByRole("link", { name: /^Closed/ }).click();
  await own.waitForURL(/closed/);
  check(
    "Closed lists the closed one",
    (await titles(own)).join() === "Winter moorings",
    await titles(own),
  );
  await own.getByRole("link", { name: /^Open/ }).click();
  await own.waitForURL((u) => !u.search.includes("closed"));
  await own.locator(".pl-sort button").first().click();
  await own.getByRole("link", { name: "Title", exact: true }).click();
  await own.waitForURL(/title-asc/);
  check(
    "Sort by Title",
    (await titles(own))[0] === "Berth booking" &&
      (await titles(own))[1] === "Bug triage",
    await titles(own),
  );
  await own.getByLabel("Search projects").fill("is:open tide");
  await own.getByRole("button", { name: "Search", exact: true }).click();
  await own.waitForURL(/tide/);
  check(
    "a search finds by title",
    (await titles(own)).join() === "Tide tables by text",
    await titles(own),
  );
  await own.getByLabel("Search projects").fill("is:open anchors");
  await own.keyboard.press("Enter");
  await own.waitForURL(/anchors/);
  check(
    "a search with no match says so, with a way back",
    (await own.getByText("No projects match this search").count()) === 1 &&
      (await own.getByRole("link", { name: "clear the search" }).count()) === 1,
  );
  await shot(own, "org-nomatch-1440-light");
  await look(own, LIST, "org");
  await peek(own, LIST, "org-sort-390-light", 390, "light", (p) =>
    p.locator(".pl-sort button").first().click(),
  );
  await peek(own, LIST, "org-new-390-dark", 390, "dark", (p) =>
    p.getByRole("button", { name: "New project", exact: true }).click(),
  );

  // A template: New project offers it beside an empty one, and starts a copy of it.
  const pilot = await gql<{
    organization: { projectV2: { id: string } };
  }>(
    rhea,
    `query{organization(login:"tide"){projectV2(number:${String(numbers.get("Pilot guide"))}){id}}}`,
  );
  await gql(
    rhea,
    "mutation($i:MarkProjectV2AsTemplateInput!){markProjectV2AsTemplate(input:$i){projectV2{id}}}",
    { projectId: pilot.organization.projectV2.id },
  );
  const openNew = (p: Page) =>
    p.getByRole("button", { name: "New project", exact: true }).click();
  await peek(own, LIST, "org-new-template-390-dark", 390, "dark", openNew);
  await peek(
    own,
    LIST,
    "org-new-template-1440-light",
    1440,
    "light",
    async (p) => {
      await openNew(p);
      await p.locator("#np-template").selectOption({ label: "Pilot guide" });
    },
  );
  await own.goto(BASE + LIST);
  await openNew(own);
  const offered = await own.locator("#np-template option").allInnerTexts();
  check(
    "New project offers the template beside an empty Project",
    offered.includes("Pilot guide") && offered.length === 2,
    offered,
  );
  await own.locator("#np-template").selectOption({ label: "Pilot guide" });
  await own.getByLabel("Project name").fill("Pilot guide 2027");
  await own.getByRole("button", { name: "Create project", exact: true }).click();
  await own.waitForURL(/\/orgs\/tide\/projects\/\d+/);
  check(
    "a Project started from the template opens, named as asked",
    (await own.getByText("Pilot guide 2027").count()) >= 1,
    at(own),
  );
  await shot(own, "org-from-template-1440-light");
  await own.goto(
    `${BASE}${LIST}?query=${encodeURIComponent("is:open is:template")}`,
  );
  check(
    "is:template lists the template alone",
    (await titles(own)).join() === "Pilot guide",
    await titles(own),
  );

  // A repository's tab: none linked, then one linked from the menu, then one made there.
  const TAB = "/tide/harbor/projects";
  await own.goto(`${BASE}/tide/harbor`);
  await tab(own).click();
  await own.waitForURL(/\/tide\/harbor\/projects$/);
  check(
    "with none linked, the tab leads to the owner's",
    (await own.locator(`main a[href="${LIST}"]`).count()) >= 1,
    (await own.locator("main").innerText()).slice(0, 400),
  );
  await look(own, TAB, "repo-none");
  await peek(own, TAB, "repo-link-1440-light", 1440, "light", (p) =>
    p.getByRole("button", { name: "Link a project" }).click(),
  );
  await peek(own, TAB, "repo-link-390-dark", 390, "dark", (p) =>
    p.getByRole("button", { name: "Link a project" }).click(),
  );
  await own.goto(BASE + TAB);
  await own.getByRole("button", { name: "Link a project" }).click();
  await own
    .locator(".rp-link button.menu-item", { hasText: "Berth booking" })
    .click();
  await own.waitForURL(/done=/);
  check(
    "Link a project links it and says so",
    (await titles(own)).includes("Berth booking") &&
      (await own.getByText("Linked Berth booking.").count()) === 1,
    await titles(own),
  );
  await own.getByRole("button", { name: "Link a project" }).click();
  const linkedRow = own.locator(".rp-link button.menu-item", {
    hasText: "Berth booking",
  });
  check(
    "a linked Project shows as linked",
    (await linkedRow.getAttribute("aria-pressed")) === "true",
  );
  await shot(own, "repo-linked-menu-1440-light", false);
  await linkedRow.click();
  await own.waitForURL(/Unlinked/);
  check(
    "choosing it again unlinks it and says so",
    !(await titles(own)).includes("Berth booking") &&
      (await own.getByText("Unlinked Berth booking.").count()) === 1,
  );
  await own.getByRole("button", { name: "Link a project" }).click();
  await linkedRow.click();
  await own.waitForURL(/Linked/);
  await own.goto(BASE + TAB);
  const made = await create(own, "Night arrivals");
  check(
    "New project on the tab is the organization's",
    made.startsWith("/orgs/tide/projects/"),
    made,
  );
  await own.goto(BASE + TAB);
  check(
    "and it's linked here",
    (await titles(own)).includes("Night arrivals"),
    await titles(own),
  );
  await look(own, TAB, "repo");

  // A person's, from their own profile.
  await own.goto(`${BASE}/rhea`);
  await tab(own).click();
  await own.waitForURL(/\/users\/rhea\/projects$/);
  check("a person's profile opens their Projects", true, at(own));
  const mine = await create(own, "Reading list");
  check(
    "New project there is the person's",
    mine.startsWith("/users/rhea/projects/"),
    mine,
  );
  await look(own, "/users/rhea/projects", "user");

  // A member who can only read the repository: the private ones too, New project, but no linking.
  const member = await signedIn(tomas);
  await member.goto(BASE + LIST);
  check(
    "a member sees the private ones",
    (await titles(member)).includes("Bug triage"),
    await titles(member),
  );
  await member.goto(BASE + TAB);
  console.log(
    `note  a reader's buttons on the repository's tab: ${JSON.stringify(await member.locator(".pl-acts button").allInnerTexts())}`,
  );
  check(
    "who can only read the repository isn't offered linking",
    (await member.getByRole("button", { name: "Link a project" }).count()) ===
      0,
  );
  await shot(member, "repo-member-1440-light");

  // Someone outside: only what's public, and no buttons that would be refused.
  const guest = await signedIn(kit);
  await guest.goto(`${BASE}/tide`);
  await tab(guest).click();
  await guest.waitForURL(/\/orgs\/tide\/projects$/);
  check(
    "someone outside sees the public ones only",
    (await titles(guest)).toSorted().join() === "Berth booking,Pilot guide",
    await titles(guest),
  );
  check(
    "and isn't offered New project",
    (await guest.getByRole("button", { name: "New project" }).count()) === 0,
  );
  await shot(guest, "org-outside-1440-light");
  await guest.goto(BASE + TAB);
  check(
    "the repository's tab shows them the public one only",
    (await titles(guest)).join() === "Berth booking",
    await titles(guest),
  );
  check(
    "with nothing they can't do",
    (await guest.locator(".pl-acts button").count()) === 0,
  );
  await guest.setViewportSize({ width: 390, height: 844 });
  await guest.emulateMedia({ colorScheme: "dark" });
  await guest.goto(BASE + TAB);
  await shot(guest, "repo-outside-390-dark");
  const hidden = await guest.goto(
    `${BASE}${LIST}/${String(numbers.get("Bug triage"))}`,
  );
  check(
    "a private Project answers as one that isn't there",
    hidden?.status() === 404,
    hidden?.status(),
  );
  await guest.goto(`${BASE}/users/rhea/projects`);
  check(
    "nor does a person's private one show",
    (await titles(guest)).length === 0 &&
      (await guest.getByText("Reading list").count()) === 0,
  );
  await shot(guest, "user-outside-390-dark");

  // Signed out: the same public ones and no more, to read, with nothing that would be refused.
  const visitor = await signedIn();
  await visitor.goto(`${BASE}/tide`);
  await tab(visitor).click();
  await visitor.waitForURL(/\/orgs\/tide\/projects$/);
  check(
    "signed out: the public ones only",
    (await titles(visitor)).toSorted().join() === "Berth booking,Pilot guide",
    await titles(visitor),
  );
  check(
    "signed out: no New project",
    (await visitor.getByRole("button", { name: "New project" }).count()) === 0,
  );
  const said = (await visitor.locator("main").innerText()).replace(
    /\n+/g,
    " | ",
  );
  check(
    "signed out: no private Project is named or counted",
    !/Bug triage|Tide tables|Winter moorings|Ferry season|Night arrivals/.test(
      said,
    ) && !/[3-9] (open|projects)/i.test(said),
    said.slice(0, 400),
  );
  await look(visitor, LIST, "org-visitor");
  await visitor.getByLabel("Search projects").fill("is:open bug");
  await visitor.keyboard.press("Enter");
  await visitor.waitForURL(/bug/);
  check(
    "signed out: a search doesn't find a private one",
    (await titles(visitor)).length === 0,
  );
  await visitor.goto(BASE + LIST);
  await visitor.getByRole("link", { name: "Berth booking" }).first().click();
  await visitor.waitForURL(/\/views\/\d+/);
  check("signed out: a public Project opens", true, at(visitor));
  await look(visitor, at(visitor), "project-visitor");
  await visitor.goto(`${BASE}/tide/harbor`);
  await tab(visitor).click();
  await visitor.waitForURL(/\/tide\/harbor\/projects$/);
  check(
    "signed out: the repository's tab has the public one only, and nothing to press",
    (await titles(visitor)).join() === "Berth booking" &&
      (await visitor.locator(".pl-acts button").count()) === 0,
    await titles(visitor),
  );
  await look(visitor, TAB, "repo-visitor");
  await visitor.goto(`${BASE}/tide/charts/projects`);
  check(
    "signed out: an empty tab doesn't ask them to link",
    !/link one|Link a project/i.test(await visitor.locator("main").innerText()),
    (await visitor.locator("main").innerText()).slice(0, 300),
  );
  await look(visitor, "/tide/charts/projects", "repo-none-visitor");
  for (const name of ["Bug triage", "Nothing"]) {
    const n = numbers.get(name) ?? 9999;
    const r = await visitor.goto(`${BASE}${LIST}/${String(n)}`);
    check(
      `signed out: ${name === "Nothing" ? "a missing" : "a private"} Project isn't there`,
      r?.status() === 404,
      r?.status(),
    );
  }

  // As messy as real work: long names, other scripts, markup, hundreds of items, most of them half done.
  const make = async (
    ownerId: string,
    title: string,
    isPublic: boolean,
  ): Promise<{ id: string; number: number }> => {
    const m = await gql<{
      createProjectV2: { projectV2: { id: string; number: number } };
    }>(
      rhea,
      "mutation($i:CreateProjectV2Input!){createProjectV2(input:$i){projectV2{id number}}}",
      { ownerId, title },
    );
    if (isPublic)
      await gql(
        rhea,
        "mutation($i:UpdateProjectV2Input!){updateProjectV2(input:$i){projectV2{id}}}",
        { projectId: m.createProjectV2.projectV2.id, public: true },
      );
    return m.createProjectV2.projectV2;
  };
  const names = [
    "Everything we still owe the harbor office before the season opens, including the parts nobody has claimed yet",
    "supercalifragilisticexpialidocious_migration_plan_without_a_single_space_in_it_v2_FINAL_final",
    "<b>Bold</b> & “quoted” plans",
    "خطة المرفأ",
    "港の計画 🚢",
    "wip",
  ];
  const messy: { id: string; number: number }[] = [];
  for (const title of names)
    messy.push(await make(organization.id, title, true));
  /** Many mutations in fewer requests, two to each: one may make 10 subrequests. */
  const many = async (all: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (let i = 0; i < all.length; i += 2) {
      const some = all.slice(i, i + 2);
      const got = await gql<Record<string, unknown>>(
        rhea,
        `mutation{${some.map((m, k) => `m${String(k)}:${m}`).join(" ")}}`,
      );
      out.push(...some.map((_, k) => JSON.stringify(got[`m${String(k)}`])));
    }
    return out;
  };
  const old = await many(
    Array.from(
      { length: 60 },
      (_, i) =>
        `createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Old sprint ${String(i + 1)}"}){projectV2{id}}`,
    ),
  );
  await many(
    old
      .filter((_, i) => i % 2 === 1)
      .map(
        (o) =>
          `updateProjectV2(input:{projectId:${JSON.stringify(/"id":"([^"]+)"/.exec(o)?.[1] ?? "")},public:true}){projectV2{id}}`,
      ),
  );
  const [huge = { id: "", number: 0 }] = messy;
  await many(
    Array.from({ length: 260 }, (_, k) => {
      const i = k + 1;
      const title =
        i % 7 === 0
          ? `${String(i)} The booking form forgets the skipper's phone number whenever the tide table behind it reloads, and nobody can say since when or on which phones`
          : i % 11 === 0
            ? `${String(i)}_unbroken_identifier_from_a_log_line_that_somebody_pasted_as_the_title_of_the_whole_item`
            : `${String(i)} todo`;
      return `addProjectV2DraftIssue(input:{projectId:${JSON.stringify(huge.id)},title:${JSON.stringify(title)}${i % 3 === 0 ? ',body:"half an idea"' : ""}}){projectItem{id}}`;
    }),
  );
  await look(visitor, LIST, "org-messy-visitor");
  check(
    "messy: the list's first page is bounded and says there's more",
    (await titles(visitor)).length <= 50,
    (await titles(visitor)).length,
  );
  check(
    "messy: markup in a name is text",
    (await visitor.locator(".lsheet .lr-title b").count()) === 0,
  );
  const ahead = visitor.getByRole("link", { name: /^(Next|Older|More)/ });
  console.log(`note  ways to more projects: ${String(await ahead.count())}`);
  if ((await ahead.count()) > 0) {
    const before = await titles(visitor);
    await ahead.first().click();
    await visitor.waitForLoadState();
    const after = await titles(visitor);
    check(
      "messy: the next page has others",
      after.length > 0 && !after.some((t) => before.includes(t)),
      [at(visitor), after.length],
    );
  }
  for (const [who, page] of [
    ["visitor", visitor],
    ["owner", own],
  ] as const) {
    await page.goto(`${BASE}${LIST}/${String(huge.number)}`);
    const count = await page.locator(".pj-row .pj-t-title").count();
    const text = await page.locator("main").innerText();
    check(`messy: ${who} opens a Project with 260 items`, count > 0, count);
    console.log(
      `note  how the page counts them: ${JSON.stringify(text.match(/[^\n]*\b260\b[^\n]*/g)?.slice(0, 5))}`,
    );
  }
  for (const [width, colorScheme] of [
    [390, "dark"],
    [1440, "light"],
  ] as const)
    await peek(
      visitor,
      at(visitor),
      `huge-visitor-${String(width)}-${colorScheme}`,
      width,
      colorScheme,
      () => Promise.resolve(),
    );

  // Made private, it's gone for someone signed out at their next request.
  await gql(
    rhea,
    "mutation($i:UpdateProjectV2Input!){updateProjectV2(input:$i){projectV2{id}}}",
    { projectId: huge.id, public: false },
  );
  const gone = await visitor.goto(`${BASE}${LIST}/${String(huge.number)}`);
  check("made private, it's gone", gone?.status() === 404, gone?.status());
  await visitor.goto(BASE + LIST);
  check(
    "and from the list",
    !(await titles(visitor)).some((t) => t.startsWith("Everything we still")),
  );

  // Archiving is its own change: walked where it's built.
  if (process.env.WALK_ARCHIVE !== "no") {
    // Archiving, on a public Project of the organization's: two from the table, one from its menu, back by
    // Undo and by Archived items; someone outside only reads them.
    const berth = `${LIST}/${String(numbers.get("Berth booking"))}`;
    const { organization: org } = await gql<{
      organization: { projectV2: { id: string } };
    }>(
      rhea,
      `query{organization(login:"tide"){projectV2(number:${String(numbers.get("Berth booking"))}){id}}}`,
    );
    const ideas = [
      "Show free berths on the map",
      "Remember the boat's length",
      "Send the gate code the evening before",
      "Let a skipper move a booking a day without losing the berth they were given",
      "Refund a storm day",
    ];
    for (const title of ideas)
      await gql(
        rhea,
        "mutation($i:AddProjectV2DraftIssueInput!){addProjectV2DraftIssue(input:$i){projectItem{id}}}",
        { projectId: org.projectV2.id, title },
      );
    await own.goto(BASE + berth);
    await own.waitForURL(/\/views\/\d+/);
    const table = at(own);
    const rowsOf = (page: Page): Promise<string[]> =>
      page.locator(".pj-row .pj-t-title").allInnerTexts();
    const pick = (page: Page, title: string) =>
      page.getByRole("checkbox", { name: `Select “${title}”` });
    const [map = "", length = "", gate = ""] = ideas;
    check("a table has every item", (await rowsOf(own)).length === 5);
    await look(own, table, "table");
    const two = async (p: Page) => {
      await pick(p, map).check();
      await pick(p, length).check();
    };
    await peek(own, table, "table-picked-1440-light", 1440, "light", two);
    await peek(own, table, "table-picked-390-dark", 390, "dark", two);
    await own.goto(BASE + table);
    await two(own);
    const both = own.getByRole("button", { name: "Archive 2 items" });
    check("the bar says how many are chosen", (await both.count()) === 1);
    await own
      .getByRole("checkbox", { name: "Select every item shown" })
      .check();
    check(
      "one box chooses every item",
      (await own.getByRole("button", { name: "Archive 5 items" }).count()) ===
        1,
    );
    await own.getByRole("button", { name: /^Clear/ }).click();
    check(
      "Clear puts the bar away",
      !(await own.locator(".pick-bar").isVisible()),
    );
    await two(own);
    await both.click();
    await own.getByText("Archived 2 items.").first().waitFor();
    check("both leave the table", (await rowsOf(own)).length === 3);
    const undo = own.getByRole("button", { name: "Undo" });
    check(
      "Undo is what the keyboard reaches next",
      await undo.evaluate((x) => x === document.activeElement),
    );
    await shot(own, "table-archived-1440-light", false);
    await undo.click();
    await own.getByText("Restored 2 items.").first().waitFor();
    check(
      "Undo brings both back where they were",
      (await rowsOf(own))[0]?.includes(map) === true &&
        (await rowsOf(own)).length === 5,
      await rowsOf(own),
    );
    await own
      .getByRole("button", { name: `Move, archive or delete “${gate}”` })
      .first()
      .click();
    await shot(own, "table-menu-1440-light", false);
    await own.getByRole("button", { name: "Archive", exact: true }).click();
    await own.getByText(`Archived “${gate}”.`).first().waitFor();
    await two(own);
    await both.click();
    await own.getByText("Archived 2 items.").first().waitFor();
    await own.getByRole("button", { name: "Project options" }).click();
    await shot(own, "project-options-1440-light", false);
    await own.getByRole("link", { name: "Archived items" }).click();
    await own.waitForURL(/\/archive$/);
    const listed = (page: Page): Promise<string[]> =>
      page.locator(".pja-title").allInnerTexts();
    check(
      "Archived items, the latest archived first",
      (await listed(own)).length === 3 && (await listed(own))[2] === gate,
      await listed(own),
    );
    await look(own, at(own), "archive");
    await peek(
      own,
      `${berth}/archive`,
      "archive-picked-390-light",
      390,
      "light",
      two,
    );
    await own.goto(`${BASE}${berth}/archive`);
    await own.getByLabel("Search archived items").fill("gate CODE");
    await own.keyboard.press("Enter");
    await own.waitForURL(/query=/);
    check(
      "a search finds by title",
      (await listed(own)).join() === gate,
      await listed(own),
    );
    await own.getByRole("button", { name: `Restore “${gate}”` }).click();
    await own.getByText(`Restored “${gate}”.`).first().waitFor();
    await shot(own, "archive-restored-1440-light");
    await own.goto(BASE + table);
    check(
      "a restored item is back where it was",
      (await rowsOf(own))[0]?.includes(gate) === true,
      await rowsOf(own),
    );
    await guest.goto(`${BASE}${berth}/archive`);
    check(
      "someone outside reads the archive and is offered nothing",
      (await listed(guest)).length === 2 &&
        (await guest.locator(".pja [type=checkbox], .pja-one").count()) === 0,
      await listed(guest),
    );
    await shot(guest, "archive-outside-390-dark");
    await own.goto(`${BASE}${berth}/archive`);
    await two(own);
    await own.getByRole("button", { name: "Restore 2 items" }).click();
    await own.getByText("Restored 2 items.").first().waitFor();
    check("an empty archive says so", (await listed(own)).length === 0);
    await shot(own, "archive-none-1440-light");

    // A field shown but not saved has its values: never a blank column.
    const rest = `/api/v3/orgs/tide/projectsV2/${String(numbers.get("Berth booking"))}`;
    await gql(
      rhea,
      "mutation($i:CreateProjectV2FieldInput!){createProjectV2Field(input:$i){projectV2Field{__typename}}}",
      { projectId: org.projectV2.id, name: "Points", dataType: "NUMBER" },
    );
    const fieldsNow = await call<
      {
        id: number;
        name: string;
        options?: { id: string; name: { raw: string } }[];
      }[]
    >(rhea, "GET", `${rest}/fields`);
    const points = fieldsNow.find((f) => f.name === "Points")?.id;
    const status = fieldsNow.find((f) => f.name === "Status");
    const state = (name: string) =>
      status?.options?.find((o) => o.name.raw === name)?.id;
    const itemsNow = await call<{ id: number }[]>(rhea, "GET", `${rest}/items`);
    for (const [i, n] of itemsNow.entries())
      await call(rhea, "PATCH", `${rest}/items/${String(n.id)}`, {
        fields: [
          { id: points, value: 40 + i },
          { id: status?.id, value: state(i % 3 === 0 ? "Done" : "Todo") },
        ],
      });
    await own.goto(BASE + table);
    await own.getByRole("button", { name: /^Fields: show or hide/ }).click();
    await own.locator("#pj-fields a", { hasText: "Points" }).click();
    await own.waitForURL(/fields=/);
    await shot(own, "table-unsaved-field-1440-light");
    const drawn = await own
      .locator(".pj-row")
      .evaluateAll((rows) =>
        rows.map(
          (r) =>
            `${r.textContent} ${[...r.querySelectorAll("input")].map((x) => x.value).join(" ")}`,
        ),
      );
    check(
      "a field shown but not saved has its values",
      drawn.length === 5 && drawn.every((v) => /\b4[0-4]\b/.test(v)),
      drawn,
    );

    // A table heading's menu: sort by it, move it, hide it.
    const heads = (page: Page): Promise<string[]> =>
      page.locator(".hm-name").allInnerTexts();
    const heading = async (page: Page, name: string, what: string) => {
      await page
        .getByRole("button", { name: new RegExp(`^${name}.*column menu`) })
        .click();
      await page
        .locator(":popover-open")
        .getByRole("link", { name: what })
        .click();
    };
    await own.goto(BASE + table);
    const before = await heads(own);
    await own.getByRole("button", { name: /^Status.*column menu/ }).click();
    await shot(own, "heading-menu-1440-light", false);
    await own.keyboard.press("Escape");
    await heading(own, "Status", "Move left");
    await own.waitForURL(/fields=/);
    check(
      "Move left moves the column",
      (await heads(own)).indexOf("Status") === before.indexOf("Status") - 1,
      await heads(own),
    );
    await heading(own, "Title", "Sort ascending");
    await own.waitForURL(/sort=/);
    const sorted = await own.locator(".pj-row .pj-t-title").allInnerTexts();
    check(
      "Sort ascending sorts, and keeps the columns as moved",
      sorted.length > 1 &&
        (await heads(own)).indexOf("Status") === before.indexOf("Status") - 1,
      sorted,
    );
    await heading(own, "Status", "Hide field");
    await own.waitForLoadState();
    check(
      "Hide field hides it",
      !(await heads(own)).includes("Status"),
      await heads(own),
    );
    await look(own, at(own), "table-sorted");
    await peek(own, table, "heading-menu-390-dark", 390, "dark", (p) =>
      p.getByRole("button", { name: /^Title.*column menu/ }).click(),
    );

    // Delete from project: asked first, and it says what stays.
    const mistake = await call<{ number: number }>(
      rhea,
      "POST",
      "/api/v3/repos/tide/harbor/issues",
      { title: "Added by mistake" },
    );
    await call(rhea, "POST", `${rest}/items`, {
      type: "Issue",
      owner: "tide",
      repo: "harbor",
      number: mistake.number,
    });
    const asks = async (page: Page, title: string) => {
      await page
        .getByRole("button", { name: `Move, archive or delete “${title}”` })
        .first()
        .click();
      await page
        .locator(":popover-open")
        .getByRole("button", { name: "Delete from project…" })
        .click();
    };
    await own.goto(BASE + table);
    await asks(own, "Added by mistake");
    check(
      "deleting an issue says it stays in its repository",
      await own
        .getByText("The issue stays in tide/harbor, as it is.")
        .isVisible(),
    );
    await shot(own, "delete-issue-1440-light", false);
    await own.keyboard.press("Escape");
    check(
      "Escape leaves it where it was",
      (await rowsOf(own)).some((t) => t.includes("Added by mistake")),
    );
    await own.goto(BASE + table);
    await asks(own, "Added by mistake");
    await own
      .getByRole("dialog")
      .getByRole("button", { name: "Delete from project" })
      .click();
    await own.getByText("The issue is still in tide/harbor.").first().waitFor();
    check(
      "it leaves the table",
      !(await rowsOf(own)).some((t) => t.includes("Added by mistake")),
    );
    check(
      "and the count goes down with it",
      (await own.locator(".pj-shown").innerText()) ===
        `${String((await rowsOf(own)).length)} items`,
      await own.locator(".pj-shown").innerText(),
    );
    await shot(own, "deleted-1440-light", false);
    await peek(own, table, "delete-draft-390-dark", 390, "dark", (p) =>
      asks(p, ideas[4] ?? ""),
    );

    // Linked pull requests and reviewers: one merged, one waiting on a review, in the table and on cards.
    const R = "/api/v3/repos/tide/harbor";
    const head = await call<{ object: { sha: string } }>(
      rhea,
      "GET",
      `${R}/git/ref/heads/main`,
    );
    const depth = await call<{ number: number }>(rhea, "POST", `${R}/issues`, {
      title: "Say the depth in both units",
    });
    const pulls: number[] = [];
    for (const [branch, title] of [
      ["feet", "Say it in feet"],
      ["both", "Say it in both, and let the reader choose which comes first"],
    ] as const) {
      await call(rhea, "POST", `${R}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: head.object.sha,
      });
      await call(rhea, "PUT", `${R}/contents/${branch}.md`, {
        message: title,
        content: btoa(`${title}\n`),
        branch,
      });
      const p = await call<{ number: number }>(rhea, "POST", `${R}/pulls`, {
        title,
        head: branch,
        base: "main",
        body: `For #${String(depth.number)}`,
      });
      pulls.push(p.number);
    }
    const [feet = 0, units = 0] = pulls;
    // Reviewing takes write on the repository.
    const invite = await call<{ id: number } | null>(
      rhea,
      "PUT",
      `${R}/collaborators/tomas`,
      { permission: "push" },
    );
    if (invite !== null)
      for (let k = 0; k < 20; k++) {
        const waiting = await call<{ id: number }[]>(
          tomas,
          "GET",
          "/api/v3/user/repository_invitations",
        );
        for (const w of waiting)
          await call(
            tomas,
            "PATCH",
            `/api/v3/user/repository_invitations/${String(w.id)}`,
            {},
          );
        if (waiting.length > 0) break;
        await new Promise((done) => setTimeout(done, 500));
      }
    await call(tomas, "POST", `${R}/pulls/${String(feet)}/reviews`, {
      event: "APPROVE",
    });
    await call(rhea, "PUT", `${R}/pulls/${String(feet)}/merge`, {});
    for (const [type, number] of [
      ["Issue", depth.number],
      ["PullRequest", feet],
      ["PullRequest", units],
    ] as const)
      await call(rhea, "POST", `${rest}/items`, {
        type,
        owner: "tide",
        repo: "harbor",
        number,
      });
    await call(
      rhea,
      "POST",
      `${R}/pulls/${String(units)}/requested_reviewers`,
      { reviewers: ["tomas"] },
    );
    const idOf = (name: string) =>
      String(fieldsNow.find((f) => f.name === name)?.id ?? 0);
    const both2 = `fields=${["Title", "Status", "Linked pull requests", "Reviewers"].map(idOf).join(",")}`;
    const rowOf = (page: Page, title: string) =>
      // By its own title: a linked pull request's name is in its issue's row too.
      page
        .locator(".pj-row")
        .filter({ has: page.locator(".pj-t-title", { hasText: title }) })
        .first();
    for (let i = 0; i < 30; i++) {
      await own.goto(`${BASE}${table}?${both2}`);
      if (
        (await rowOf(own, "Say it in both")
          .getByRole("img", { name: "Review requested" })
          .count()) > 0
      )
        break;
      await own.waitForTimeout(1000);
    }
    const depthRow = await rowOf(own, "Say the depth").innerText();
    check(
      "an issue's row has the pull requests that name it",
      depthRow.includes(`#${String(feet)}`) &&
        depthRow.includes(`#${String(units)}`),
      depthRow,
    );
    check(
      "and says which is merged",
      (await rowOf(own, "Say the depth")
        .getByRole("img", { name: "Merged pull request" })
        .count()) === 1,
    );
    check(
      "a pull request's row says who approved it",
      (await rowOf(own, "Say it in feet")
        .getByRole("img", { name: "Approved" })
        .count()) === 1,
    );
    check(
      "and who's asked",
      (await rowOf(own, "Say it in both")
        .getByRole("img", { name: "Review requested" })
        .count()) === 1,
    );
    await look(own, `${table}?${both2}`, "table-linked");
    await look(own, `${table}?layout=board&${both2}`, "board-linked");
    await own.goto(`${BASE}${table}?layout=board&${both2}`);
    await own
      .locator(".pj-card", { hasText: "Say the depth" })
      .getByRole("link", {
        name: new RegExp(`^#?${String(feet)}|#${String(feet)}`),
      })
      .first()
      .click();
    await own.waitForURL(new RegExp(`/pull/${String(feet)}$`));
    check("a linked pull request on a card opens itself, not the card", true);

    // A board column's menu: a limit, its details, hiding it, showing it again; with lanes on a phone too.
    const asBoard = `${table}?layout=board`;
    const menuOf = (page: Page, name: string) =>
      page.getByRole("button", {
        name: `Column “${name}”: limit, details and hiding`,
      });
    const press = (name: string) =>
      own.locator(":popover-open").getByRole("button", { name }).last().click();
    await own.goto(BASE + asBoard);
    await menuOf(own, "Todo").click();
    await shot(own, "column-menu-1440-light", false);
    await press("Set limit");
    await own.getByLabel("Limit for Todo").fill("1");
    await shot(own, "column-limit-1440-light", false);
    await press("Save limit");
    await own.getByText("“Todo” has a limit of 1.").first().waitFor();
    check(
      "a column over its limit says so",
      (await own.getByText("over its limit of 1").count()) === 1,
    );
    await menuOf(own, "Done").click();
    await press("Edit details");
    const details = own.locator(":popover-open").last();
    await details
      .getByLabel("Description")
      .fill("Told to the skipper, and paid");
    await details.getByLabel("Pink").check();
    await shot(own, "column-details-1440-light", false);
    await press("Save details");
    await own.getByText("Saved the column “Done”.").first().waitFor();
    check(
      "its description shows under its name",
      (await own.getByText("Told to the skipper, and paid").count()) >= 1,
    );
    await menuOf(own, "In Progress").click();
    await press("Hide from view");
    await own.getByText("Hid the column “In Progress”.").first().waitFor();
    await look(own, asBoard, "board-hidden");
    await peek(
      own,
      asBoard,
      "column-details-390-dark",
      390,
      "dark",
      async (p) => {
        await menuOf(p, "Done").click();
        await press("Edit details");
      },
    );
    await look(own, `${asBoard}&group=${String(points)}`, "board-lanes");
    await own.goto(BASE + asBoard);
    await own
      .getByRole("button", { name: "Show the column “In Progress”" })
      .click();
    await own.getByText("“In Progress” shows again.").first().waitFor();
    check(
      "Show brings the column back, with its menu",
      (await menuOf(own, "In Progress").count()) === 1,
    );
    await visitor.goto(BASE + asBoard);
    check(
      "signed out: a board has its columns and no menus for them",
      (await visitor.getByRole("button", { name: /^Column “/ }).count()) ===
        0 && (await visitor.locator(".pj-col-name").count()) >= 3,
    );
  }
} catch (e) {
  bad++;
  console.log(`STOPPED ${String((e as Error).stack).slice(0, 900)}`);
  for (const p of open)
    console.log(
      `STOPPED at ${p.url()} ${(
        await p
          .locator("main")
          .innerText({ timeout: 2000 })
          .catch(() => "")
      )
        .slice(0, 500)
        .replace(/\n+/g, " | ")}`,
    );
} finally {
  await chrome?.close().catch(() => undefined);
  serve.kill("SIGTERM");
  await idp.close().catch(() => undefined);
}
for (const s of shots) {
  const [name = "", data = ""] = s.split(" ");
  for (let i = 0; i < data.length; i += 4000)
    console.log(`SHOT ${name} ${data.slice(i, i + 4000)}`);
}
console.log(bad === 0 ? "walk passed" : `walk: ${String(bad)} failed`);
process.exitCode = bad === 0 ? 0 : 1;
setTimeout(() => process.exit(), 8000).unref();
