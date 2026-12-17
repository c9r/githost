-- The unread count every signed-in page's header asks for (countUnread): only the unread threads
-- still open, so the count visits those few and not every open thread the Inbox has kept, read or
-- not (threads_list leads with done, which every open thread shares). #393 journey 1.
CREATE INDEX threads_unread ON threads (updated_at) WHERE unread = 1 AND done = 0;
