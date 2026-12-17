-- The pulls aspect, version 15: pull requests by their base's commit, so whether an id is one a pull
-- keeps (a read by id, PacksSql.selectRootsAmong over PullsSql.ROOTS) is a probe for each of its roots.
CREATE INDEX pulls_base_oid ON pulls (base_oid);
