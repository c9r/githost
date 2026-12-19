// A setup file for each Workers-pool suite whose Domains queue work: the pool puts each test's
// storage back under objects that stay alive, so what an object's queue holds in memory (its alarm
// as set, when it's next due: lib/queue-sql.ts) would outlive the rows it describes. Nothing in
// production replaces an object's storage under it; its own deleteAll forgets (QueueOps.forget).
import { beforeEach } from "vitest";
import * as QueueSql from "../../src/queue-sql.ts";

beforeEach(() => {
  QueueSql.forgetAll();
});
