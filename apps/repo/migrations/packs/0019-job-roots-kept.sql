-- pack_job_roots is kept between jobs from here on, and brought up to date before each rather than
-- cleared and copied whole (reclaim-ops.ts copyRoots): each job writes the roots that changed, not
-- every root. Its roots object lists the visible roots first, each part by oid (selectRootsPage),
-- which this index reads a page at a time, rather than sorting the whole table for every page.
CREATE INDEX pack_job_roots_visible ON pack_job_roots (visible, oid);
