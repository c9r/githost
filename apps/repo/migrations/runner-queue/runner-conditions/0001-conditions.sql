-- RunnerQueue aspect "runner-conditions" v1, on the runner aspect's table: what stands on a self-hosted runner, as
-- githostd last said it (a JSON array of sentences, such as a permission mode it replaced or a folder Claude Code
-- doesn't trust). Written only when what it says changes; null until a report has said. An empty array: nothing
-- stands.
ALTER TABLE runner ADD COLUMN conditions TEXT;
