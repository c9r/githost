// What the Repo Domain writes in D1's directory (program design/directory.md): repo is the single
// writer of `directory.repos`. One interface, so the shell codes against it while the directory
// module moves from the gateway (apps/gateway/src/directory/repos-d1.ts). Each call is one D1
// subrequest, and each is idempotent: a second call changes nothing and doesn't error.

interface DirectoryPort {
  /** The row moves from ready to deleting: the name stays taken until `release`. */
  markDeleting(repoId: number): Promise<void>;
  /** Delete the repository's rows by id, freeing its name. A newer repository under the name is untouched. */
  release(repoId: number): Promise<void>;
  /** A transfer: the row's owner and payer. */
  move(repoId: number, ownerId: number, tenantId: number): Promise<void>;
}

export type { DirectoryPort as Port };
