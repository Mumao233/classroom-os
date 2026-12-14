-- Install after manage.sql under the site's maintenance lock. Rollback:
-- SET LOCAL classroom.alpha_cloud = 'rollback'; then run this same script.
-- Keep ciphertext, one-use operation ids and ALL committed exposure on rollback.
DO $install$
DECLARE
  direction text := coalesce(nullif(current_setting('classroom.alpha_cloud',true),''),'upgrade');
  writer oid := 'classroom_web_session_writer'::regrole;
  runtime oid := 'classroom_web_runtime'::regrole;
  gateway oid := 'classroom_text_gateway'::regrole;
  ns oid := to_regnamespace('alpha_cloud');
BEGIN
  IF current_database()<>'classroom_text' OR direction NOT IN ('upgrade','rollback')
     OR public.classroom_web_schema_revision() IS DISTINCT FROM '0029_admin_seat'
     OR (SELECT count(*) FROM pg_roles WHERE oid IN (writer,runtime) AND NOT rolcanlogin
         AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))<>2
     OR NOT EXISTS (SELECT FROM pg_roles WHERE oid=gateway AND rolcanlogin AND NOT rolinherit
         AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
     OR EXISTS (SELECT FROM pg_auth_members WHERE member=gateway) THEN
    RAISE EXCEPTION 'incorrect cloud role or database';
  END IF;
  IF ns IS NOT NULL AND (
       obj_description(ns,'pg_namespace') IS DISTINCT FROM 'classroom-alpha-cloud-1'
       OR (SELECT nspowner FROM pg_namespace WHERE oid=ns)<>writer
       OR (SELECT count(*) FROM pg_class WHERE relnamespace=ns AND relkind='r' AND relowner=writer
           AND relname IN ('credentials','changes','requests'))<>3
       OR (SELECT count(*) FROM pg_proc WHERE pronamespace=ns)<>2
       OR (SELECT count(*) FROM pg_proc WHERE pronamespace=ns AND prosecdef
            AND proconfig=ARRAY['search_path=pg_catalog'] AND obj_description(oid,'pg_proc')='classroom-alpha-cloud-1'
            AND ((oid=to_regprocedure('alpha_cloud.access(jsonb)') AND proowner=writer)
              OR (oid=to_regprocedure('alpha_cloud.limits(uuid,timestamptz,timestamptz)') AND proowner=runtime)))<>2
     ) THEN
    RAISE EXCEPTION 'unrecognized cloud installation';
  END IF;
  IF direction='rollback' THEN
    IF ns IS NOT NULL THEN
      REVOKE EXECUTE ON FUNCTION alpha_cloud.access(jsonb) FROM classroom_text_gateway;
      REVOKE USAGE ON SCHEMA alpha_cloud FROM classroom_text_gateway;
    END IF;
    RETURN;
  END IF;
  IF obj_description(to_regprocedure('billing_api.alpha_manage(jsonb)'),'pg_proc')
       IS DISTINCT FROM 'classroom-alpha-manage-1'
     OR NOT has_function_privilege(gateway,'billing_api.alpha_manage(jsonb)','EXECUTE')
     OR NOT has_function_privilege(writer,'public.classroom_web_beta_password_pending()','EXECUTE')
     OR NOT has_function_privilege(runtime,'billing_api.lock_budget(timestamptz)','EXECUTE')
     OR has_function_privilege(gateway,'billing_api.apply_admin(jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'cloud prerequisites not met';
  END IF;
  IF ns IS NULL THEN
    CREATE SCHEMA alpha_cloud AUTHORIZATION classroom_web_session_writer;
    COMMENT ON SCHEMA alpha_cloud IS 'classroom-alpha-cloud-1';
    REVOKE ALL ON SCHEMA alpha_cloud FROM PUBLIC;
    CREATE TABLE alpha_cloud.credentials (
      kind text PRIMARY KEY, model text NOT NULL, revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
      sealed text CHECK(length(sealed) BETWEEN 60 AND 720),
      CHECK((kind='ai' AND model IN ('qwen-plus','qwen-flash')) OR
            (kind='asr' AND model IN ('fun-asr-realtime','fun-asr-realtime-2026-02-28')))
    );
    INSERT INTO alpha_cloud.credentials(kind,model) VALUES ('asr','fun-asr-realtime'),('ai','qwen-plus');
    CREATE TABLE alpha_cloud.changes (
      operation_id uuid PRIMARY KEY, actor_id uuid NOT NULL, kind text NOT NULL,
      model text NOT NULL, revision bigint NOT NULL, configured boolean NOT NULL,
      changed_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(kind,revision)
    );
    CREATE TABLE alpha_cloud.requests (
      operation_id uuid PRIMARY KEY, owner_id uuid NOT NULL, session_id uuid NOT NULL,
      device_id uuid NOT NULL, classroom_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('ai','asr')),
      model text NOT NULL, revision bigint NOT NULL, capability_hash text,
      month_start timestamptz NOT NULL, day_start timestamptz NOT NULL,
      started_at timestamptz NOT NULL, last_seen timestamptz NOT NULL,
      state text NOT NULL CHECK(state IN ('active','settled','unknown')),
      samples bigint NOT NULL CHECK(samples>=0),
      units bigint NOT NULL CHECK(units>0), risk_microyuan bigint NOT NULL CHECK(risk_microyuan>0),
      CHECK((state='active')=(capability_hash IS NOT NULL))
    );
    CREATE UNIQUE INDEX alpha_one_stream ON alpha_cloud.requests(kind) WHERE kind='asr' AND state='active';
    CREATE INDEX alpha_cycle ON alpha_cloud.requests(month_start,kind,owner_id);
    CREATE INDEX alpha_expiry ON alpha_cloud.requests(last_seen) WHERE state='active';
    ALTER TABLE alpha_cloud.credentials OWNER TO classroom_web_session_writer;
    ALTER TABLE alpha_cloud.changes OWNER TO classroom_web_session_writer;
    ALTER TABLE alpha_cloud.requests OWNER TO classroom_web_session_writer;
    REVOKE ALL ON ALL TABLES IN SCHEMA alpha_cloud FROM PUBLIC;
  END IF;

  -- Resolve the authenticated owner's live classroom and individual limits as
  -- the existing RLS role. No billing or classroom grant is added to the writer.
  EXECUTE $ddl$
    CREATE OR REPLACE FUNCTION alpha_cloud.limits(room uuid,month_at timestamptz,day_at timestamptz)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $limits$
    DECLARE
      budget jsonb;
      quotas jsonb;
      actor uuid := nullif(current_setting('app.owner_id',true),'')::uuid;
    BEGIN
      IF room IS NOT NULL THEN
        PERFORM id FROM public.class_sessions WHERE id=room AND owner_id=actor AND deleted_at IS NULL FOR SHARE;
        IF NOT FOUND OR public.classroom_web_qa_class_live(room) IS DISTINCT FROM true THEN RETURN NULL; END IF;
      END IF;
      budget := billing_api.lock_budget(month_at);
      IF room IS NULL THEN RETURN budget; END IF;
      SELECT coalesce(jsonb_object_agg(resource,limit_value),'{}'::jsonb) INTO quotas
        FROM public.quota_periods WHERE owner_id=actor
          AND ((period_start=day_at AND resource='asr_day_ms') OR
               (period_start=month_at AND resource IN ('asr_month_ms','interactive_month_count')));
      RETURN budget||jsonb_build_object('quotas',quotas);
    END $limits$
  $ddl$;
  ALTER FUNCTION alpha_cloud.limits(uuid,timestamptz,timestamptz) OWNER TO classroom_web_runtime;
  REVOKE ALL ON FUNCTION alpha_cloud.limits(uuid,timestamptz,timestamptz) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION alpha_cloud.limits(uuid,timestamptz,timestamptz) TO classroom_web_session_writer;
  COMMENT ON FUNCTION alpha_cloud.limits(uuid,timestamptz,timestamptz) IS 'classroom-alpha-cloud-1';

  EXECUTE $ddl$
    CREATE OR REPLACE FUNCTION alpha_cloud.access(p jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $access$
    DECLARE
      action text := p->>'action';
      service text := p->>'kind';
      op uuid := (p->>'op')::uuid;
      token text := p->>'capability';
      s jsonb;
      actor uuid;
      room uuid;
      proof public.auth_challenges%ROWTYPE;
      cred alpha_cloud.credentials%ROWTYPE;
      req alpha_cloud.requests%ROWTYPE;
      answer jsonb;
      now_at timestamptz;
      day_at timestamptz;
      month_at timestamptz;
      budget jsonb;
      sample_count bigint := 0;
      amount bigint;
      risk bigint;
      actual bigint;
      total numeric;
      pool numeric;
      personal numeric;
      daily numeric;
      final_state text := 'unknown';
    BEGIN
      IF action IS NULL OR action NOT IN ('status','configure','begin','advance','recheck','finish')
         OR (action<>'status' AND op IS NULL) THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
      END IF;
      IF action='finish' THEN
        -- An in-flight call still needs to be accounted for after logout.
        -- The high-entropy receipt is only held by the provider transport.
        SELECT * INTO req FROM alpha_cloud.requests
          WHERE operation_id=op AND state='active' AND capability_hash=token;
        IF NOT FOUND THEN RETURN jsonb_build_object('error','TASK_CONFLICT'); END IF;
        PERFORM alpha_cloud.limits(NULL,req.month_start,NULL);
        SELECT * INTO req FROM alpha_cloud.requests
          WHERE operation_id=op AND state='active' AND capability_hash=token FOR UPDATE;
        IF NOT FOUND THEN RETURN jsonb_build_object('error','TASK_CONFLICT'); END IF;
        amount := req.units;
        risk := req.risk_microyuan;
        actual := (p->>'usage')::bigint;
        IF actual BETWEEN 1 AND 9007199254740991 THEN
          IF req.kind='asr' THEN
            IF req.samples>0 AND actual BETWEEN (req.samples+15999)/16000 AND req.units
               AND req.last_seen>clock_timestamp()-interval '90 seconds' THEN
              final_state := 'settled';
              amount := actual;
            ELSE
              amount := greatest(amount,actual);
            END IF;
            risk := amount*330;
          ELSIF actual<=risk AND req.last_seen>clock_timestamp()-interval '90 seconds' THEN
            final_state := 'settled';
            risk := actual;
          ELSE
            risk := greatest(risk,actual);
          END IF;
        END IF;
        UPDATE alpha_cloud.requests SET state=final_state,capability_hash=NULL,units=amount,
          risk_microyuan=risk,last_seen=clock_timestamp() WHERE operation_id=op;
        RETURN jsonb_build_object('state',final_state);
      END IF;

      IF action='configure' THEN
        s := identity_api.lock_account(jsonb_build_object('token_hash',p->>'token_hash'));
      ELSE
        s := identity_api.validate_session(jsonb_build_object('token_hash',p->>'token_hash','touch',false));
      END IF;
      actor := (s->>'owner_id')::uuid;
      IF actor IS NULL OR coalesce(s->>'role','') NOT IN ('student','admin')
         OR (s->>'role'='admin' AND s->>'mfa_level' IS DISTINCT FROM 'totp') THEN
        RETURN jsonb_build_object('error','FORBIDDEN');
      END IF;
      PERFORM set_config('app.owner_id',actor::text,true);
      IF public.classroom_web_beta_password_pending() IS DISTINCT FROM false THEN
        RETURN jsonb_build_object('error','FORBIDDEN');
      END IF;
      IF action='configure' THEN
        IF s->>'role'<>'admin' THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
        SELECT * INTO proof FROM public.auth_challenges WHERE token_hash=p->>'proof_hash'
          AND kind='verified' AND owner_id=actor FOR UPDATE;
        IF NOT FOUND OR proof.consumed_at IS NOT NULL OR proof.expires_at<=clock_timestamp()
           OR proof.security_epoch IS DISTINCT FROM (s->>'epoch')::bigint
           OR proof.scope->>'mode' IS DISTINCT FROM 'reauth' OR proof.scope->>'mfa_level' IS DISTINCT FROM 'totp'
           OR p->>'commitment' IS NULL OR proof.scope->>'binding' IS DISTINCT FROM p->>'commitment' THEN
          RETURN jsonb_build_object('error','REAUTH_REQUIRED');
        END IF;
        UPDATE public.auth_challenges SET consumed_at=clock_timestamp() WHERE id=proof.id;
        SELECT * INTO cred FROM alpha_cloud.credentials WHERE kind=service FOR UPDATE;
        IF NOT FOUND OR p->>'model' IS NULL OR NOT p ? 'sealed'
           OR (service='ai' AND p->>'model' NOT IN ('qwen-plus','qwen-flash'))
           OR (service='asr' AND p->>'model' NOT IN ('fun-asr-realtime','fun-asr-realtime-2026-02-28')) THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        IF EXISTS (SELECT FROM alpha_cloud.changes WHERE operation_id=op) THEN
          RETURN jsonb_build_object('error','IDEMPOTENCY_MISMATCH');
        END IF;
        IF cred.revision IS DISTINCT FROM (p->>'revision')::bigint THEN
          RETURN jsonb_build_object('error','REVISION_CONFLICT');
        END IF;
        INSERT INTO alpha_cloud.changes(operation_id,actor_id,kind,model,revision,configured)
          VALUES(op,actor,service,p->>'model',cred.revision+1,p->>'sealed' IS NOT NULL)
          ON CONFLICT(operation_id) DO NOTHING;
        IF NOT FOUND THEN RETURN jsonb_build_object('error','IDEMPOTENCY_MISMATCH'); END IF;
        UPDATE alpha_cloud.credentials SET revision=revision+1,model=p->>'model',sealed=p->>'sealed'
          WHERE kind=service;
      END IF;
      IF action IN ('status','configure') THEN
        SELECT jsonb_object_agg(kind,jsonb_build_object('model',model,'revision',revision,
             'configured',sealed IS NOT NULL)) INTO answer FROM alpha_cloud.credentials;
        RETURN answer;
      END IF;
      IF token IS NULL OR token !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
      END IF;
      SELECT * INTO cred FROM alpha_cloud.credentials WHERE kind=service FOR SHARE;
      IF NOT FOUND OR cred.sealed IS NULL THEN RETURN jsonb_build_object('error','SERVICE_DISABLED'); END IF;
      IF cred.model IS DISTINCT FROM p->>'model' OR cred.revision IS DISTINCT FROM (p->>'revision')::bigint THEN
        RETURN jsonb_build_object('error','REVISION_CONFLICT');
      END IF;
      IF action IN ('advance','recheck') THEN
        SELECT * INTO req FROM alpha_cloud.requests WHERE operation_id=op AND kind=service
          AND state='active' AND capability_hash=token AND owner_id=actor
          AND session_id=(s->>'session_id')::uuid AND device_id=(s->>'device_id')::uuid;
        IF NOT FOUND OR (action='advance' AND service<>'asr') OR cred.revision<>req.revision OR cred.model<>req.model THEN
          RETURN jsonb_build_object('error','FORBIDDEN');
        END IF;
        room := req.classroom_id;
      ELSE
        room := (p->>'classroom')::uuid;
      END IF;
      IF room IS NULL THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
      now_at := clock_timestamp();
      day_at := date_trunc('day',now_at,'Asia/Shanghai');
      month_at := date_trunc('month',now_at,'Asia/Shanghai');
      IF action='advance' AND day_at<>req.day_start THEN
        RETURN jsonb_build_object('error','TASK_CONFLICT');
      END IF;
      -- The existing PR-11a row serializes all risk checks including both pools.
      budget := alpha_cloud.limits(room,month_at,day_at);
      IF budget IS NULL THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
      now_at := clock_timestamp();
      IF date_trunc('day',now_at,'Asia/Shanghai')<>day_at OR now_at>=(s->>'expires_at')::timestamptz
         OR budget->>'stage' IS DISTINCT FROM '10' OR (budget->'pools'->>service) IS NULL THEN
        RETURN jsonb_build_object('error','SERVICE_DISABLED');
      END IF;
      IF action='recheck' THEN
        IF req.last_seen<=now_at-interval '90 seconds' THEN
          RETURN jsonb_build_object('error','TASK_CONFLICT');
        END IF;
        RETURN '{}'::jsonb;
      END IF;
      -- Idle jobs can never be resumed. Retain all their cost and personal usage.
      UPDATE alpha_cloud.requests SET state='unknown',capability_hash=NULL
        WHERE state='active' AND last_seen<=now_at-interval '90 seconds';
      IF action='advance' THEN
        SELECT * INTO req FROM alpha_cloud.requests WHERE operation_id=op
          AND state='active' AND capability_hash=token FOR UPDATE;
        sample_count := (p->>'samples')::bigint;
        IF NOT FOUND OR sample_count IS NULL OR sample_count<=req.samples OR sample_count>1382400000 THEN
          RETURN jsonb_build_object('error','TASK_CONFLICT');
        END IF;
      ELSIF EXISTS (SELECT FROM alpha_cloud.requests WHERE operation_id=op) THEN
        RETURN jsonb_build_object('error','IDEMPOTENCY_MISMATCH');
      ELSIF service='asr' AND EXISTS (SELECT FROM alpha_cloud.requests WHERE state='active' AND kind='asr') THEN
        RETURN jsonb_build_object('error','TASK_CONFLICT');
      END IF;
      IF service='asr' THEN
        -- Round cumulative 16 kHz samples once. Hold at least 10s of headroom
        -- in 30s blocks, starting with 120s before the first upstream byte.
        amount := greatest(120,(((sample_count+15999)/16000+10+29)/30)*30);
        risk := amount*330;
      ELSE
        amount := 1;
        risk := CASE cred.model WHEN 'qwen-plus' THEN 5082317 ELSE 1270580 END;
      END IF;
      SELECT coalesce(sum(risk_microyuan),0),
             coalesce(sum(risk_microyuan) FILTER (WHERE kind=service),0),
             coalesce(sum(units) FILTER (WHERE kind=service AND owner_id=actor),0),
             coalesce(sum(units) FILTER (WHERE kind=service AND owner_id=actor AND day_start=day_at),0)
        INTO total,pool,personal,daily FROM alpha_cloud.requests
        WHERE month_start=month_at AND operation_id<>op;
      IF (service='asr' AND (
            (personal+amount)*1000>coalesce((budget->'quotas'->>'asr_month_ms')::bigint,43200000)
            OR (daily+amount)*1000>coalesce((budget->'quotas'->>'asr_day_ms')::bigint,10800000)))
         OR (service='ai' AND personal+1>(budget->'quotas'->>'interactive_month_count')::bigint) THEN
        RETURN jsonb_build_object('error','QUOTA_EXCEEDED');
      END IF;
      IF total+risk+(budget->>'risk')::numeric>
            least(400000000,(budget->>'budget_microyuan')::numeric-(budget->>'safety_microyuan')::numeric)
         OR pool+risk+coalesce((budget->'pool_risk'->>service)::numeric,0)>
            least((budget->'pools'->>service)::numeric,CASE service WHEN 'asr' THEN 160000000 ELSE 105000000 END)
      THEN RETURN jsonb_build_object('error','BUDGET_EXCEEDED'); END IF;
      IF action='advance' THEN
        UPDATE alpha_cloud.requests SET units=amount,risk_microyuan=risk,samples=sample_count,
          last_seen=now_at WHERE operation_id=op;
        RETURN '{}'::jsonb;
      END IF;
      INSERT INTO alpha_cloud.requests(operation_id,owner_id,session_id,device_id,classroom_id,kind,model,
        revision,capability_hash,month_start,day_start,started_at,last_seen,state,samples,units,risk_microyuan)
        VALUES(op,actor,(s->>'session_id')::uuid,(s->>'device_id')::uuid,room,service,cred.model,
          cred.revision,token,month_at,day_at,now_at,now_at,'active',0,amount,risk)
        ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN RETURN jsonb_build_object('error','TASK_CONFLICT'); END IF;
      RETURN jsonb_build_object('sealed',cred.sealed);
    END $access$
  $ddl$;
  ALTER FUNCTION alpha_cloud.access(jsonb) OWNER TO classroom_web_session_writer;
  REVOKE ALL ON FUNCTION alpha_cloud.access(jsonb) FROM PUBLIC;
  COMMENT ON FUNCTION alpha_cloud.access(jsonb) IS 'classroom-alpha-cloud-1';
  GRANT USAGE ON SCHEMA alpha_cloud TO classroom_text_gateway;
  GRANT EXECUTE ON FUNCTION alpha_cloud.access(jsonb) TO classroom_text_gateway;
END $install$;
