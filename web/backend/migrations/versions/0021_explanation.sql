-- Explanation plans use the interactive Question task engine.
ALTER TABLE generation_plans DROP CONSTRAINT generation_plans_kind_check,
  ADD CONSTRAINT generation_plans_kind_check CHECK(kind IN ('ai_question','ai_explanation','review_summary','asr_retranscribe'));
ALTER TABLE tasks DROP CONSTRAINT ck_tasks_qa_plan;

ALTER TABLE tasks ADD CONSTRAINT ck_tasks_qa_plan CHECK (
      (schema_version='1' AND plan_id IS NULL) OR
      (schema_version='pr07a-1' AND plan_id IS NOT NULL AND class_session_id IS NOT NULL AND kind IN ('ai_question','ai_explanation')) OR
      (schema_version IN ('pr07b-1','pr07b-batch-1') AND plan_id IS NOT NULL AND class_session_id IS NOT NULL AND kind='review_summary') OR
      (schema_version='pr08c-1' AND plan_id IS NULL AND class_session_id IS NULL AND kind IN ('import','export')) OR
      (schema_version='pr06b-1' AND plan_id IS NULL AND class_session_id IS NOT NULL AND kind='asr_live') OR
      (schema_version='pr06c-1' AND plan_id IS NOT NULL AND class_session_id IS NOT NULL AND kind='asr_retranscribe'));

CREATE OR REPLACE FUNCTION public.classroom_web_guard_qa_plan() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $fn$
BEGIN
 IF (to_jsonb(NEW)-ARRAY['consumed_task_id','consumed_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['consumed_task_id','consumed_at'])
    OR OLD.consumed_task_id IS NOT NULL OR NEW.consumed_task_id IS NULL THEN
   RAISE EXCEPTION 'generation plan can be consumed once' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT FROM tasks t WHERE t.owner_id=NEW.owner_id AND t.id=NEW.consumed_task_id
    AND t.plan_id=NEW.id AND t.class_session_id=NEW.class_session_id AND t.kind=NEW.kind
    AND ((NEW.kind IN ('ai_question','ai_explanation') AND t.schema_version='pr07a-1') OR
         (NEW.kind='review_summary' AND t.schema_version IN ('pr07b-1','pr07b-batch-1')) OR
         (NEW.kind='asr_retranscribe' AND t.schema_version='pr06c-1' AND t.parent_task_id IS NULL))) THEN
   RAISE EXCEPTION 'consumed task must belong to this plan and classroom' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END
$fn$;

-- A slide snapshot contains immutable version IDs in citation order. The
-- dispatcher sees only columns needed to determine if a saved result is live.
GRANT SELECT (id,owner_id,class_session_id,asset_id) ON slides TO classroom_web_task_dispatcher;
GRANT SELECT (id,owner_id,slide_id,removed) ON slide_versions TO classroom_web_task_dispatcher;
GRANT SELECT (id,owner_id,class_session_id,kind,mime_type,status,expires_at,hard_expire_at,access_revoked_at,deleted_at)
  ON media_assets TO classroom_web_task_dispatcher;
CREATE POLICY slide_dispatch_metadata ON slides FOR SELECT TO classroom_web_task_dispatcher USING (true);
CREATE POLICY slide_version_dispatch_metadata ON slide_versions FOR SELECT TO classroom_web_task_dispatcher USING (true);
CREATE POLICY slide_dispatch_metadata ON media_assets FOR SELECT TO classroom_web_task_dispatcher USING (kind='slide');

-- Classify each snapshot without granting recovery access to its scope JSON.
ALTER TABLE public.source_snapshots ADD COLUMN uses_slide_versions boolean
  GENERATED ALWAYS AS (coalesce(scope->>'scope'='slides', false)) STORED;
GRANT SELECT (uses_slide_versions) ON public.source_snapshots TO classroom_web_task_dispatcher;

CREATE FUNCTION classroom_web_slide_versions_live(ids uuid[], classroom uuid, principal uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $fn$
 SELECT cardinality(ids) BETWEEN 1 AND 12 AND NOT EXISTS (
   SELECT FROM unnest(ids) v(id) WHERE NOT EXISTS (
     SELECT FROM slide_versions history
     JOIN slides s ON s.owner_id=history.owner_id AND s.id=history.slide_id
     JOIN media_assets m ON m.owner_id=s.owner_id AND m.id=s.asset_id
     WHERE history.id=v.id AND NOT history.removed
       AND s.owner_id=principal AND s.class_session_id=classroom AND m.class_session_id=classroom
       AND m.kind='slide' AND m.mime_type LIKE 'image/%' AND m.status='committed'
       AND m.access_revoked_at IS NULL AND m.deleted_at IS NULL
       AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())
       AND (m.hard_expire_at IS NULL OR m.hard_expire_at>statement_timestamp())))
$fn$;
REVOKE ALL ON FUNCTION classroom_web_slide_versions_live(uuid[],uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION classroom_web_slide_versions_live(uuid[],uuid,uuid)
  TO classroom_web_runtime,classroom_web_task_dispatcher;

ALTER POLICY qa_snapshots_owner ON source_snapshots USING (
 owner_id=nullif(current_setting('app.owner_id',true),'')::uuid AND classroom_web_qa_class_live(class_session_id)
 AND CASE WHEN scope->>'scope'='slides' THEN classroom_web_slide_versions_live(source_ids,class_session_id,owner_id)
          ELSE classroom_web_qa_sources_live(source_ids) END);

CREATE OR REPLACE FUNCTION classroom_web_guard_qa_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS (SELECT FROM class_sessions s WHERE s.owner_id=NEW.owner_id AND s.id=NEW.class_session_id
      AND s.course_material_version_id=NEW.course_material_version_id)
    OR (CASE WHEN NEW.scope->>'scope'='slides' THEN
       NOT classroom_web_slide_versions_live(NEW.source_ids,NEW.class_session_id,NEW.owner_id)
       OR EXISTS (SELECT FROM slide_versions v JOIN slides s ON (s.owner_id,s.id)=(v.owner_id,v.slide_id)
           JOIN slide_versions live ON live.owner_id=s.owner_id AND live.id=s.current_version_id
           WHERE v.id=ANY(NEW.source_ids) AND live.removed)
       OR NEW.scope->'slide_ids' IS DISTINCT FROM (SELECT jsonb_agg(v.slide_id ORDER BY ref.n)
           FROM unnest(NEW.source_ids) WITH ORDINALITY ref(id,n) JOIN slide_versions v ON v.id=ref.id)
    ELSE EXISTS (SELECT FROM unnest(NEW.source_ids) x(id) WHERE NOT EXISTS (
      SELECT FROM qa_sources s WHERE s.owner_id=NEW.owner_id AND s.id=x.id AND s.class_session_id=NEW.class_session_id)) END) THEN
   RAISE EXCEPTION 'snapshot must use its classroom sources and material version' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION classroom_web_qa_plan_available(plan uuid, principal uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $available$
  SELECT EXISTS (
    SELECT FROM public.generation_plans p JOIN public.source_snapshots s
      ON s.owner_id=p.owner_id AND s.id=p.snapshot_id
      JOIN public.class_sessions cs ON cs.owner_id=s.owner_id AND cs.id=s.class_session_id
      JOIN public.courses c ON c.owner_id=cs.owner_id AND c.id=cs.course_id
      JOIN public.semesters e ON e.owner_id=c.owner_id AND e.id=c.semester_id
      JOIN public.course_material_versions m ON m.owner_id=cs.owner_id AND m.id=cs.course_material_version_id
      JOIN public.courses mc ON mc.owner_id=m.owner_id AND mc.id=m.course_id
      JOIN public.semesters me ON me.owner_id=mc.owner_id AND me.id=mc.semester_id
    WHERE p.id=plan AND p.owner_id=principal AND cardinality(s.source_ids)>0
      AND cs.deleted_at IS NULL AND c.deleted_at IS NULL AND e.deleted_at IS NULL
      AND mc.deleted_at IS NULL AND me.deleted_at IS NULL
      AND NOT EXISTS (SELECT FROM public.deletion_tombstones d WHERE d.owner_id=principal AND (
        (d.resource_type='account' AND d.resource_id=principal)
        OR (d.resource_type='class_session' AND d.resource_id=cs.id)
        OR (d.resource_type='course_material_version' AND d.resource_id=m.id)
        OR (d.resource_type='course' AND d.resource_id IN (c.id,mc.id))
        OR (d.resource_type='semester' AND d.resource_id IN (e.id,me.id))))
      AND CASE WHEN s.uses_slide_versions
        THEN classroom_web_slide_versions_live(s.source_ids,s.class_session_id,principal)
        ELSE NOT EXISTS (SELECT FROM unnest(s.source_ids) AS source(id)
        WHERE NOT EXISTS (SELECT FROM public.qa_sources q
          WHERE q.owner_id=principal AND q.id=source.id
            AND q.class_session_id=s.class_session_id AND q.revoked_at IS NULL)) END);
$available$;
