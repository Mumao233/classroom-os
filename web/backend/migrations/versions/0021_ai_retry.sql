-- Each original attempt can authorize exactly one successor. The first execution
-- receipt remains the authority on what the user consented to send.
CREATE TABLE generation_retry_intents (
    owner_id uuid NOT NULL,
    original_attempt_id uuid PRIMARY KEY,
    parent_task_id uuid NOT NULL,
    consent_task_id uuid NOT NULL,
    successor_plan_id uuid NOT NULL UNIQUE,
    FOREIGN KEY (owner_id, original_attempt_id) REFERENCES task_attempts(owner_id,id),
    FOREIGN KEY (owner_id, parent_task_id) REFERENCES tasks(owner_id,id),
    FOREIGN KEY (owner_id, consent_task_id) REFERENCES tasks(owner_id,id),
    FOREIGN KEY (owner_id, successor_plan_id) REFERENCES generation_plans(owner_id,id)
);
ALTER TABLE generation_retry_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE generation_retry_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY generation_retry_owner ON generation_retry_intents TO classroom_web_runtime
    USING (owner_id=nullif(current_setting('app.owner_id',true),'')::uuid
        AND classroom_web_qa_plan_live(successor_plan_id));
GRANT SELECT, INSERT ON generation_retry_intents TO classroom_web_runtime;

-- A retry root executes its own (physical slot 0) call. frozen_batch_index
-- retains the original logical order; inherited slots reference the row that
-- actually produced their result, without binding a task to two batch rows.
ALTER TABLE review_batches ADD COLUMN frozen_batch_index integer
    CHECK(frozen_batch_index BETWEEN 0 AND 31),
    ADD COLUMN reused_batch_id uuid,
    ADD FOREIGN KEY (owner_id,reused_batch_id) REFERENCES review_batches(owner_id,id),
    ADD CHECK (reused_batch_id IS NULL OR
        (reused_batch_id<>id AND task_id IS NULL AND frozen_batch_index IS NOT NULL));
CREATE UNIQUE INDEX uq_review_retry_index ON review_batches(owner_id,plan_id,frozen_batch_index)
    WHERE frozen_batch_index IS NOT NULL;
