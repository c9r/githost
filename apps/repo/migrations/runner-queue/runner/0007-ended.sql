-- RunnerQueue aspect "runner-queue" v7: the start (ms) of the last container whose end was heard
-- (POST /ended), so an end told again, as the engine does when it hears no answer, frees nothing twice.
ALTER TABLE runner ADD COLUMN ended_start INTEGER;
