// Export and restore (docs/BACKUP.md), on the upgrade test's seeded state (tests/upgrade/run.mjs):
// export the seeded repository `upa` with scripts/backup.mjs, verify the files, restore them into a
// new repository on the same instance, back up the whole instance, and restore into a second, empty
// instance; then read each copy as the original was read (snapshot.mjs) and compare. Returns
// problems as readable lines.
import { join } from "node:path";
import { backupAll, client, exportRepo, restoreRepo, verifyExport } from "../../scripts/backup.mjs";
import { compare, snapshot } from "./snapshot.mjs";

/** The seed's grants on upa (seed.mjs): a restore keeps the target's access, so they're granted again. */
const GRANTS = { "bot-a": "write", "bot-b": "write", hal: "read", rot: "read" };

/**
 * What legitimately differs in a restored copy, beside its name: its own repository id, its
 * webhooks (switched off by a restore; their secrets stay behind), and when it was last written.
 */
const DIFFERS = [/\.id$/, /\.node_id$/, /^repos\.upa\.(hooks|hook)\b/, /\.(pushed_at|updated_at)$/];

/** `manifest` with upa pointing at `name`, and only upa. */
function aimed(manifest, name, principals = manifest.principals) {
  const repos = { upa: { ...manifest.repos.upa, name, full: `acceptance/${name}`, api: name, v3: `/api/v3/repos/acceptance/${name}`, git: name } };
  return { ...manifest, principals, repos };
}

/** A copy's snapshot of upa, its own name and URLs read as the original's. */
function asOriginal(snap, name) {
  return JSON.parse(JSON.stringify(snap.repos.upa).replace(new RegExp(`\\b${name}\\b`, "g"), "upa"));
}

function differences(want, got) {
  return compare({ repos: { upa: want } }, { repos: { upa: got } }).filter((d) => !DIFFERS.some((re) => re.test(d.split(":")[0])));
}

export async function exportRestoreCheck({ base, admin, manifest, work, serveEmpty }) {
  const problems = [];
  const c = client(base, admin);
  const one = aimed(manifest, "upa");
  const want = (await snapshot({ base, admin, manifest: one, work: join(work, "snap-original") })).repos.upa;
  const dir = join(work, "export-upa");
  const t0 = Date.now();
  const contents = await exportRepo(c, "upa", dir);
  const rows = Object.values(contents.tables).reduce((a, t) => a + t.rows, 0);
  process.stderr.write(`[export] upa: ${rows} rows in ${Object.keys(contents.tables).length} tables, ${contents.objects.length} objects, ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  const bad = await verifyExport(dir);
  if (bad.length) return [`the export isn't whole: ${bad.join("; ")}`];

  const grant = async (cl, name) => {
    for (const [who, role] of Object.entries(GRANTS)) await cl.json("PUT", `/api/repos/${name}/grants/${who}`, { body: { role } });
  };

  // The same instance, a new name.
  await restoreRepo(c, dir, "upa-copy");
  await grant(c, "upa-copy");
  const same = await snapshot({ base, admin, manifest: aimed(manifest, "upa-copy"), work: join(work, "snap-copy") });
  for (const d of differences(want, asOriginal(same, "upa-copy"))) problems.push(`restored on the same instance: ${d}`);

  // The instance backup: every repository, one bounded request at a time, each export whole.
  const all = join(work, "backup");
  const b = await backupAll(c, all);
  for (const f of b.failed) problems.push(`backup: ${f.repo} failed: ${f.error}`);
  for (const name of ["upa", "uporg/svc", "upa-copy"]) {
    if (!b.done.includes(name)) problems.push(`backup: ${name} not backed up (done: ${b.done.join(", ")})`);
    else for (const p of await verifyExport(join(all, ...name.split("/")))) problems.push(`backup of ${name}: ${p}`);
  }

  // A second, empty instance: the people and agents exist there by login, with tokens of their own.
  const other = await serveEmpty();
  try {
    const o = client(other.base, admin);
    const principals = {};
    for (const [name, p] of Object.entries(manifest.principals)) {
      if (p.revoked) {
        principals[name] = { ...p, token: "ghp_none" }; // never made there: its token is refused, as it was here
        continue;
      }
      const made = await o.json("POST", "/api/principals", { body: { name, kind: p.kind === "human" ? "human" : "agent", ...(p.admin ? { admin: true } : {}), ...(p.owner ? { owner: p.owner } : {}) } });
      // Reads that used a fine-grained token use the account's own token there.
      principals[name] = { ...p, token: made.token, oldToken: "ghp_none", ...(p.fineGrained ? { fineGrained: { ...p.fineGrained, token: made.token } } : {}) };
    }
    await restoreRepo(o, dir, "upa");
    await grant(o, "upa");
    const there = await snapshot({ base: other.base, admin, manifest: aimed(manifest, "upa", principals), work: join(work, "snap-other") });
    for (const d of differences(want, there.repos.upa)) problems.push(`restored on another instance: ${d}`);
  } finally {
    await other.stop();
  }
  return problems;
}
