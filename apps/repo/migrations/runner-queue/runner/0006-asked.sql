-- RunnerQueue aspect "runner-queue" v6: when the runner last asked for work (POST /jobs/take), ms. Its
-- main loop asks every 25 s or so and never waits on a save, a clone or a job, so a container whose
-- githostd stops asking while work is open is gone (the engine's container-life.ts). Null: never asked.
ALTER TABLE runner ADD COLUMN asked_at INTEGER;
