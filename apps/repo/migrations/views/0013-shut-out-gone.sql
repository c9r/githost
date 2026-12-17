-- The shut-out list's table goes (reach 0020 deleted its rows, with their audit entries). It is
-- reach's, but dropped here: a new Tenant runs every reach entry before views 0009, which makes
-- these triggers on it, so only after that can the table go.
DROP TRIGGER agent_reach_shut_out_ai;
DROP TRIGGER agent_reach_shut_out_ad;
DROP TABLE shut_out;
