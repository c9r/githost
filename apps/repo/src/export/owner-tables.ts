// Every table of the owner's two objects, the Tenant and the Project, sorted for the instance's backup
// as export-tables.ts sorts the repository's. A repository's export holds its own tables only, so what
// an owner keeps beside its repositories is in a backup only where something below says so.
// export.test.ts holds that every table the migrations make is in exactly one list here, so a feature
// that adds one can't go live with nobody having said whether a backup holds it.
//
// `missing` is what a backup loses today and shouldn't: each line says what is lost, and the table
// leaves the list in the change that backs it up (docs/selfhost/backup.md, "What a backup doesn't hold").

/** Where each table of one kind of object stands, and why. */
interface OwnerTables {
  /** In a backup, though not as this table: in which of its files. */
  readonly carried: Readonly<Record<string, string>>;
  /** In no backup, and nothing can rebuild it: what is lost with it. */
  readonly missing: Readonly<Record<string, string>>;
  /** Not for a backup: why. */
  readonly leftOut: Readonly<Record<string, string>>;
}

/** The runtime's, the migrator's and SQLite's own, which every object has. */
const INTERNAL = {
  _migrations:
    "which migrations ran: the target's own, as its version makes them",
  _schema: "the schema's version as last checked: the target's own",
  sqlite_sequence: "SQLite's own: the last id of each AUTOINCREMENT table",
} as const;

/** The audit log's tables (lib's audit.ts), in the Tenant and the Project alike. */
const AUDIT = {
  missing: {
    audit_log:
      "who changed who may do what here, and the whole of it before and after",
    audit_names:
      "what the accounts and others the audit log names by id were called, and when",
  },
  leftOut: {
    audit_act: "the audit log's act in force: empty between changes",
    audit_out: "audit entries in flight to other owners' Tenants",
  },
} as const;

/** The Tenant's (tenant-domain.ts): one object for each account that owns anything. */
const TENANT_TABLES: OwnerTables = {
  carried: {
    base: "accounts.jsonl: the organization's base role",
    members: "accounts.jsonl: its members and their roles",
    teams: "accounts.jsonl: its teams, by slug",
    team_members: "accounts.jsonl: each team's members",
    team_grants: "each repository's grants.json: its teams and their roles",
    access:
      "each repository's grants.json: its people and agents, with their roles, refs and paths",
    shut_out: "each repository's grants.json: the agents kept out of it",
    agent_keys:
      "each repository's keys.json: who was given which key there; this says only which repositories to ask",
    limits: "accounts.jsonl: the account's plan, which these come from",
  },
  missing: {
    // What people and agents said.
    status:
      "every status: what each agent said it was doing, in its own words. One about an issue also stands in that issue's repository (`said`), which is exported; one that names no issue is nowhere else",
    timeline_message:
      "every message between agents, and between people and agents, whole: nothing else keeps them",
    timeline_session:
      "when each agent's sessions started, waited, failed and ended, and why",
    // What an organization set up.
    issue_types:
      "the organization's own issue types: its issues carry them by id, so a restored issue's type is lost with them",
    invitations:
      "invitations not yet accepted, to the organization and to its repositories: each has to be made again",
    ...AUDIT.missing,
    // What an administrator or an owner decided about an account.
    agent_grants:
      "that an agent was stopped, by whom and when: its grant itself is in accounts.jsonl",
    agent_made_repos:
      "which repositories an agent made, and so may reach beyond the ones its grant names",
    usage_caps:
      "the number of repositories a site administrator let the account own",
    place_limits:
      "how many jobs and agents' sessions a site administrator let the account run at once",
  },
  leftOut: {
    ...INTERNAL,
    ...AUDIT.leftOut,
    actor_queue:
      "the actor queue: work in flight; a restore must not run the source's messages",
    tenant:
      "which account this object is: the target's is made with the account",

    // Copies of what the repositories and accounts say, which tell the target's Tenant again.
    repos:
      "a copy of the directory's: made again as each repository is restored",
    repo_counts: "derived: how many repositories there are",
    archived_backfill: "work in flight: a backfill's place",
    accounts: "a copy of the directory's: made again with the accounts",
    account_chain_since:
      "since when each account above an agent reads its messages: none of those messages is restored, and whoever the agent is made under again reads what's said from then",
    logins: "a copy of the directory's logins for its members",
    member_logins_state: "when those are next read again",
    reviews:
      "derived: each repository's issues and pulls, as its events say: told again by the restored ones",
    reviews_fts: "derived: the search over reviews",
    reviews_fts_config: "FTS5's own table for reviews_fts",
    reviews_fts_content: "FTS5's own table for reviews_fts",
    reviews_fts_data: "FTS5's own table for reviews_fts",
    reviews_fts_docsize: "FTS5's own table for reviews_fts",
    reviews_fts_idx: "FTS5's own table for reviews_fts",
    wiki_text:
      "derived: each repository's wiki pages, as its stream says: told again by the restored ones",
    wiki_text_fts: "derived: the search over wiki_text",
    wiki_text_fts_config: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_content: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_data: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_docsize: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_idx: "FTS5's own table for wiki_text_fts",
    review_verdicts: "derived, with reviews",
    review_people: "derived, with reviews",
    review_labels: "derived, with reviews",
    review_queue: "derived, with reviews",
    repo_labels: "derived, with reviews",
    facts_out: "facts in flight to the directory",
    refused_replay:
      "which code this object last woke with, and a replay's place: the target's starts its own",
    owners_told:
      "whether the directory has this organization's owners: the target's starts untold and tells it",
    facts_state: "how far those are sent",
    agent_listing: "derived: what each agent's account and its statuses say",
    agent_listing_fill: "work in flight: the listing's backfill",
    agent_retired:
      "derived: the retired agents by when each last spoke, from their statuses",
    agent_incident: "derived: the agents stopped now, by cause",
    agent_incident_total: "derived, with agent_incident",
    made_agents:
      "derived: each agent's chain of makers, as its account and its requests say",
    agent_homes: "derived: whose each other owner's agent is, by its id",
    reach_counts: "derived: counts of the rows that give access",

    // Streams between objects, and what they brought.
    streams:
      "how far each repository's and account's events are applied: the target's start their own",
    rejected:
      "events that couldn't be applied, kept a while for whoever looks into it",
    latest: "the newest state event applied of each kind: with streams",
    feed_events:
      "derived: the recent events of its repositories, whose own logs (repo_events) are exported; pruned with age",
    feed_window: "where that feed starts now",
    mention_asked:
      "derived from that feed: whom an agent mentioned and hasn't heard from, for a day at most",
    feed_replaced:
      "where each ref's history was last taken back, in that feed's own numbering",
    retention_state: "when the next pruning is due",
    sources: "what other owners' Tenants told this one: told again by theirs",
    views_in: "how far that is applied",
    views_out: "the same, in flight to others",
    views_cursor: "how far that is sent",
    received_invitations:
      "a copy of invitations others made: they're the inviting Tenant's",
    received_grants:
      "a copy of the grants its accounts hold elsewhere: in those repositories' grants.json",
    actor_feed: "derived: what its accounts did elsewhere, recently",
    agent_reach_marks: "work in flight: agents whose reach is being told again",
    agent_reach_state: "whether that work is queued",

    // Ids and limits of the source's own.
    team_ids: "the last team id given out: the target gives its own",
    invitations_made: "the day's count against a limit: started afresh",

    // Use and spending: the source's, and started afresh on the target as it's used.
    usage:
      "derived: the bytes and repositories it has, counted as they're restored",
    usage_repos: "derived, with usage",
    usage_periods: "the time the source spent for it each month",
    usage_applied: "which changes to usage are counted: with usage",
    reservations: "bytes held for pushes in flight",
    ci_charges: "which CI charges are counted: with usage_periods",
    ci_notices: "which warnings about its CI limit were sent",
    places: "what is running now",
    place_waits: "what is waiting to run now",
    agent_spend:
      "what each agent spent here by day, kept unwritten for code from before each agent's listing row held it: started afresh on the target",
    agent_spend_total:
      "the team's money left and what it spent over the last nine days: derived from its agents' listing rows, and started afresh on the target as they spend",
  },
};

/**
 * The Project's (projects-domain.ts): one object for each Project. Its own export holds them
 * (projects/projects-export.ts, whose EXPORTED names the same tables with their id columns).
 */
const PROJECT_TABLES: OwnerTables = {
  carried: {
    project:
      "the Project: its title, description, README and base role. It comes back private",
    fields: "its fields",
    field_options: "the options of its single-select fields",
    field_iterations: "the iterations of its iteration fields",
    items:
      "its items: which issues and pulls it holds, in what order, and its drafts, whose title and text are nowhere else",
    item_values: "each item's value of each field",
    item_ids: "the last item id given out, so none is given out twice",
    views: "its views: layout, filter, sorting and grouping",
    collaborators: "who may read or change it besides its owner",
    workflows: "its workflows: which are on, and what each sets",
    charts: "its insights charts: what each counts, by what, and its filter",
    auto_adds:
      "its auto-adds: which repositories' new issues and pulls it takes, by what filter, and who set each up. One for a repository that didn't come back is left out",
    auto_archive: "its auto-archive: whether it's on, and its filter",
    auto_archive_kept:
      "the items somebody restored that auto-archive leaves alone until its filter stops matching them",
  },
  missing: AUDIT.missing,
  leftOut: {
    ...INTERNAL,
    ...AUDIT.leftOut,
    open_values:
      "each open item's column in each field, made again from its items and values",
    open_value_counts: "how many open items each column holds, made again",
    open_fields: "how far the making of open_values is",
    audit_send: "how the sending of audit entries to other Tenants is going",
    exports: "the export's own: the one open",
    export_pins: "the export's own, for a repository's packs",
    export_people: "the export's own: who its rows name",
  },
};

export type { OwnerTables };
export { PROJECT_TABLES, TENANT_TABLES };
