// A branch protection rule put in place by a test that isn't about who put it: the audit log's
// triggers refuse one with no act in force.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ProtectionSql from "../../src/protection/protection-sql.ts";

function inAct(sql: SqlStorage, change: () => void): void {
  sql.exec(
    `INSERT INTO audit_act (id, head) VALUES (1, '{"v":1,"act":"a test","at":1,"by":null}')`,
  );
  change();
  sql.exec("DELETE FROM audit_act");
}

const put = (...params: Parameters<typeof ProtectionSql.put>): void => {
  inAct(params[0], () => {
    ProtectionSql.put(...params);
  });
};

const remove = (...params: Parameters<typeof ProtectionSql.remove>): void => {
  inAct(params[0], () => {
    ProtectionSql.remove(...params);
  });
};

export { put, remove };
