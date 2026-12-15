// The repositories auth's session reads reach in the workerd suite (test/fake-repo-service.ts
// answers RepoService's /code/blobs from them): each one's main and its files there. Any other
// repository is one the agent can't read.

interface RepoFiles {
  /** Its main's commit: blobs at main, or at this id, answer from `files`. */
  readonly commit: string;
  readonly files: Readonly<Record<string, string>>;
}

const REPO_FILES: Readonly<Record<string, RepoFiles>> = {
  /** A program with no config: its roles in `roles/`, CLAUDE.md importing a note. */
  "mona/program": {
    commit: "1".repeat(40),
    files: {
      "roles/lead.md": "# Lead\n\nYou lead the program.\n",
      "roles/scout.md": "# Scout\n\nYou look ahead.\n",
      "CLAUDE.md": "# The program\n\n@notes/style.md\n\nKeep the record.\n",
      "notes/style.md": "Write plainly.\n",
    },
  },
  /** A program whose config keeps its roles in `crew/` and its transcripts off; no CLAUDE.md. */
  "mona/crew": {
    commit: "2".repeat(40),
    files: {
      ".githost/config": "# The crew\nroles: crew\ntranscripts: off\n",
      "crew/lead.md": "# Crew lead\n",
    },
  },
  /** A goal repository with no config: githost's defaults. */
  "mona/site": { commit: "3".repeat(40), files: {} },
  /** A goal repository whose transcripts are kept 7 days. */
  "mona/brief": {
    commit: "4".repeat(40),
    files: { ".githost/config": "transcripts_days: 7\n" },
  },
};

export type { RepoFiles };
export { REPO_FILES };
