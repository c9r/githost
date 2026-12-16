-- Decision files are gone: what an Inbox holds is a review, merge or run approval held here, keyed
-- `decision/<id>` (decisions-feed.ts). The cards record passes fed it for decision files go.
DELETE FROM decisions WHERE path NOT LIKE 'decision/%';
