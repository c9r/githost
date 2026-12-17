-- The refs aspect, version 15: the log by the tip each update set, for a cover's packs since (program
-- projects/platform/notebooks/cover-flight.md, "A cover built for a tip that has since moved"). A
-- since-pack's bottom is the tip a push built on; selectHeldTips finds the updates that set it, one
-- probe each, to prove the cover holds it.
CREATE INDEX ref_log_new ON ref_log (new);
