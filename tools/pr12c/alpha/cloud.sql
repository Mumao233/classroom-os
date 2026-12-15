-- Install after manage.sql under the site's maintenance lock. Rollback:
-- SET LOCAL classroom.alpha_cloud = 'rollback'; then run this same script.
-- Keep ciphertext, one-use operation ids and ALL committed exposure on rollback.
-- To run the #69 HTTP worker again, use 'legacy' instead. It may use only
-- original Beijing envelopes. Re-apply 'upgrade' for the configurable worker.
DO $install$
DECLARE
  direction text := coalesce(nullif(current_setting('classroom.alpha_cloud',true),''),'upgrade');
  writer oid := 'classroom_web_session_writer'::regrole;
  runtime oid := 'classroom_web_runtime'::regrole;
  gateway oid := 'classroom_text_gateway'::regrole;
  ns oid := to_regnamespace('alpha_cloud');
  migrating boolean;
BEGIN
  IF current_database()<>'classroom_text' OR direction NOT IN ('upgrade','rollback','legacy')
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
     OR NOT has_function_privilege(runtime,'public.classroom_web_deletion_admission()','EXECUTE')
     OR NOT has_function_privilege(runtime,'public.classroom_web_ledger_witness()','EXECUTE')
     OR has_function_privilege(gateway,'public.classroom_web_deletion_admission()','EXECUTE')
     OR has_function_privilege(runtime,'public.classroom_web_open_deletion_gate(xid8)','EXECUTE')
     OR has_function_privilege(runtime,'public.classroom_web_close_deletion_gate()','EXECUTE')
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

  -- Serialize the migration with credential changes and admissions. An active
  -- stream must first drain. Never reset pending exposure to make a switch fit.
  LOCK TABLE alpha_cloud.credentials, alpha_cloud.requests IN ACCESS EXCLUSIVE MODE;
  migrating := NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='alpha_cloud.credentials'::regclass
      AND attname='envelope_version' AND NOT attisdropped);
  IF EXISTS (SELECT FROM alpha_cloud.requests WHERE state='active'
             AND last_seen>clock_timestamp()-interval '90 seconds') THEN
    RAISE EXCEPTION 'cloud requests must drain before provider upgrade';
  END IF;
  -- Additive, nullable fields let the preceding V2 worker run on cutback.
  -- Never reconstruct a missing receipt from a reservation, fee or WAV length.
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='alpha_cloud.requests'::regclass
                 AND attname IN ('input_tokens','output_tokens','asr_seconds') AND NOT attisdropped) THEN
    ALTER TABLE alpha_cloud.requests
      ADD COLUMN input_tokens integer,
      ADD COLUMN output_tokens integer,
      ADD COLUMN asr_seconds integer,
      ADD CONSTRAINT cloud_provider_meter CHECK (
        (input_tokens IS NULL AND output_tokens IS NULL AND asr_seconds IS NULL) OR
        (state='settled' AND (
          (kind='ai' AND asr_seconds IS NULL AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL
           AND input_tokens BETWEEN 1 AND 1048576 AND output_tokens BETWEEN 1 AND 1024) OR
          (kind='asr' AND input_tokens IS NULL AND output_tokens IS NULL AND asr_seconds IS NOT NULL
           AND asr_seconds BETWEEN 1 AND 86400 AND asr_seconds=units)
        )));
  ELSIF (SELECT count(*) FROM pg_attribute WHERE attrelid='alpha_cloud.requests'::regclass
         AND attname IN ('input_tokens','output_tokens','asr_seconds') AND NOT attisdropped
         AND atttypid='integer'::regtype AND NOT attnotnull AND NOT atthasdef)<>3
        OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='alpha_cloud.requests'::regclass
                       AND conname='cloud_provider_meter' AND contype='c' AND convalidated) THEN
    RAISE EXCEPTION 'unrecognized provider receipt columns';
  END IF;
  IF migrating THEN
    -- The original unnamed cross-column check was created by #69. Preserve
    -- every nonce, ciphertext and revision while binding v1 to its sole origin.
    ALTER TABLE alpha_cloud.credentials
      DROP CONSTRAINT credentials_check,
      ADD COLUMN api_url text,
      ADD COLUMN envelope_version smallint NOT NULL DEFAULT 1,
      ADD COLUMN legacy_mode boolean NOT NULL DEFAULT false;
    UPDATE alpha_cloud.credentials SET api_url=CASE kind
      WHEN 'ai' THEN 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
      WHEN 'asr' THEN 'wss://dashscope.aliyuncs.com/api-ws/v1/inference' END;
    ALTER TABLE alpha_cloud.credentials
      ALTER COLUMN api_url SET NOT NULL,
      ADD CONSTRAINT cloud_endpoint CHECK (
        kind IN ('asr','ai') AND length(api_url)<=512
        AND model COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
        AND split_part(api_url,'/',1)=CASE kind WHEN 'ai' THEN 'https:' ELSE 'wss:' END
        AND envelope_version IN (1,2)),
      ADD CONSTRAINT cloud_v1_origin CHECK (envelope_version<>1 OR
        (kind='ai' AND model IN ('qwen-plus','qwen-flash')
         AND api_url='https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions') OR
        (kind='asr' AND model IN ('fun-asr-realtime','fun-asr-realtime-2026-02-28')
         AND api_url='wss://dashscope.aliyuncs.com/api-ws/v1/inference'));
  END IF;
  UPDATE alpha_cloud.credentials SET legacy_mode=(direction='legacy')
    WHERE legacy_mode IS DISTINCT FROM (direction='legacy');

  -- Resolve the authenticated owner's live classroom and individual limits as
  -- the existing RLS role. No billing or classroom grant is added to the writer.
  EXECUTE $ddl$
    CREATE OR REPLACE FUNCTION alpha_cloud.limits(room uuid,month_at timestamptz,day_at timestamptz)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $limits$
    DECLARE
      budget jsonb;
      quotas jsonb;
      gate text;
      actor uuid := nullif(current_setting('app.owner_id',true),'')::uuid;
    BEGIN
      IF room IS NOT NULL THEN
        PERFORM id FROM public.class_sessions WHERE id=room AND owner_id=actor AND deleted_at IS NULL FOR SHARE;
        IF NOT FOUND OR public.classroom_web_qa_class_live(room) IS DISTINCT FROM true THEN RETURN NULL; END IF;
      END IF;
      budget := billing_api.lock_budget(month_at);
      -- Finish must remain possible while recovery blocks all new work.
      IF room IS NULL THEN RETURN budget; END IF;
      SELECT public.classroom_web_deletion_admission() INTO gate
        WHERE EXISTS (SELECT FROM public.classroom_web_ledger_witness()
                      WHERE generation=0 AND entry_hash=repeat('0',64));
      IF gate IS NULL THEN RETURN jsonb_build_object('error','SERVICE_DISABLED'); END IF;
      SELECT coalesce(jsonb_object_agg(resource,limit_value),'{}'::jsonb) INTO quotas
        FROM public.quota_periods WHERE owner_id=actor
          AND ((period_start=day_at AND resource='asr_day_ms') OR
               (period_start=month_at AND resource IN ('asr_month_ms','interactive_month_count')));
      RETURN budget||jsonb_build_object('quotas',quotas,'gate',gate);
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
      recipient uuid;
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
      policy jsonb;
      site_daily numeric;
      amount bigint;
      risk bigint;
      actual bigint;
      total numeric;
      pool numeric;
      personal numeric;
      daily numeric;
      final_state text := 'unknown';
      receipt_input integer;
      receipt_output integer;
      report_month text;
      after_key text;
      destination text := p->>'api_url';
      hostname text;
      preset boolean;
    BEGIN
      IF action IS NULL OR action NOT IN ('status','configure','begin','advance','recheck','finish','quota','usage','meters','settings','publish')
         OR (action NOT IN ('status','quota','usage','meters','settings') AND op IS NULL) THEN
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
            IF req.samples>0 AND actual BETWEEN (req.samples+15999)/16000 AND least(req.units,86400)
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
            -- The V2 transport validates total = prompt + completion. Keep both
            -- counters atomically with settlement. Older workers send cost only.
            IF p->>'input_tokens' IS NOT NULL OR p->>'output_tokens' IS NOT NULL THEN
              IF jsonb_typeof(p->'input_tokens')='number' AND jsonb_typeof(p->'output_tokens')='number'
                 AND p->>'input_tokens' ~ '^[1-9][0-9]{0,6}$' AND p->>'output_tokens' ~ '^[1-9][0-9]{0,3}$'
                 AND (p->>'input_tokens')::integer<=1048576 AND (p->>'output_tokens')::integer<=1024 THEN
                receipt_input := (p->>'input_tokens')::integer;
                receipt_output := (p->>'output_tokens')::integer;
              ELSE
                final_state := 'unknown';
                risk := req.risk_microyuan;
              END IF;
            END IF;
          ELSE
            risk := greatest(risk,actual);
          END IF;
        END IF;
        UPDATE alpha_cloud.requests SET state=final_state,capability_hash=NULL,units=amount,
          input_tokens=receipt_input,output_tokens=receipt_output,
          asr_seconds=CASE WHEN req.kind='asr' AND final_state='settled' THEN actual END,
          risk_microyuan=risk,last_seen=clock_timestamp() WHERE operation_id=op;
        RETURN jsonb_build_object('state',final_state);
      END IF;

      IF action='quota' AND p->>'recipient' IS NOT NULL THEN
        -- The existing admin projection locks both users in UUID order before the session.
        recipient := (p->>'recipient')::uuid;
        IF billing_api.authorize_quota(p->>'token_hash',recipient) IS DISTINCT FROM 'AUTHORIZED'
           OR NOT EXISTS (SELECT FROM public.users WHERE id=recipient AND state='active' AND deleted_at IS NULL) THEN
          RETURN jsonb_build_object('error','FORBIDDEN');
        END IF;
      END IF;
      IF action IN ('configure','publish') THEN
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
      IF action='meters' THEN
        IF s->>'role' IS DISTINCT FROM 'admin' OR s->>'mfa_level' IS DISTINCT FROM 'totp' THEN
          RETURN jsonb_build_object('error','FORBIDDEN');
        END IF;
        now_at := clock_timestamp();
        report_month := coalesce(p->>'month',to_char(now_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM'));
        after_key := coalesce(p->>'cursor','');
        IF report_month !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$'
           OR (after_key<>'' AND (after_key !~ '^[0-9]{8}[0-9a-f]{64}$'
               OR left(after_key,6)<>replace(report_month,'-',''))) THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        month_at := (report_month||'-01 00:00:00 Asia/Shanghai')::timestamptz;
        -- One row per operation in requests. Aggregate before joining the
        -- administrator's account labels. No question, recording or key leaves.
        -- Prior V2 stored confirmed ASR duration in units only at settlement.
        -- Ignore holds, unknowns, and rows without a consistent sample count.
        WITH metered AS (
          SELECT day_start,owner_id,kind,model,state,last_seen,input_tokens,output_tokens,
                 coalesce(asr_seconds, CASE WHEN kind='asr' AND state='settled' AND samples>0
                   AND units BETWEEN (samples+15999)/16000 AND 86400 AND risk_microyuan=units*330
                   THEN units END) AS duration
            FROM alpha_cloud.requests WHERE month_start=month_at
        ), grouped AS (
          SELECT to_char(day_start AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
                 owner_id AS user_id,kind,model,count(*) AS requests,
                 count(*) FILTER (WHERE input_tokens IS NOT NULL OR duration IS NOT NULL) AS reported,
                 count(*) FILTER (WHERE state='active' AND last_seen>now_at-interval '90 seconds') AS pending,
                 sum(input_tokens) AS input_tokens,sum(output_tokens) AS output_tokens,
                 sum(input_tokens+output_tokens) AS total_tokens,sum(duration) AS asr_seconds
            FROM metered
            GROUP BY day_start,owner_id,kind,model
        ), keyed AS (
          SELECT g.*,g.requests-g.reported-g.pending AS missing,
            (replace(g.day,'-','') || encode(sha256(convert_to(g.user_id::text||g.kind||g.model,'UTF8')),'hex'))
              COLLATE "C" AS marker
            FROM grouped g
        ), page AS (
          SELECT k.*,row_number() OVER (ORDER BY k.marker) AS rn
            FROM keyed k WHERE k.marker>after_key ORDER BY k.marker LIMIT 65
        )
        SELECT jsonb_build_object('month',report_month,
          'next_cursor',CASE WHEN count(*)>64 THEN max(page.marker) FILTER (WHERE page.rn=64) END,
          'items',coalesce(jsonb_agg((to_jsonb(page)-'rn'-'marker')||jsonb_build_object('email',u.normalized_email)
                           ORDER BY page.marker) FILTER (WHERE page.rn<=64),'[]'::jsonb))
          INTO answer FROM page LEFT JOIN public.users u
            ON u.id=page.user_id AND u.deleted_at IS NULL AND u.state<>'erased';
        RETURN answer;
      END IF;
      IF action IN ('quota','usage') THEN
        IF (action='usage' OR recipient IS NOT NULL) AND s->>'role'<>'admin' THEN
          RETURN jsonb_build_object('error','FORBIDDEN');
        END IF;
        recipient := coalesce(recipient,actor);
        month_at := (p->>'month_start')::timestamptz;
        day_at := (p->>'day_start')::timestamptz;
        IF month_at IS NULL OR (action='quota' AND day_at IS NULL) THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        -- These are read-only projections. Count raw ledger exposure only
        -- once. A crashed stream stays charged even before the next admission.
        now_at := clock_timestamp();
        SELECT coalesce(jsonb_object_agg(phase,amounts),'{}'::jsonb) INTO answer FROM (
          SELECT CASE WHEN state<>'active' THEN state
                      WHEN last_seen<=now_at-interval '90 seconds' THEN 'unknown'
                      ELSE 'reserved' END AS phase,
            CASE WHEN action='usage' THEN to_jsonb(sum(risk_microyuan))
                 ELSE jsonb_build_object(
                   'asr_day_ms',coalesce(sum(units) FILTER (WHERE kind='asr' AND day_start=day_at),0)*1000,
                   'asr_month_ms',coalesce(sum(units) FILTER (WHERE kind='asr'),0)*1000,
                   'interactive_month_count',coalesce(sum(units) FILTER (WHERE kind='ai'),0))
            END AS amounts
          FROM alpha_cloud.requests WHERE month_start=month_at AND (action='usage' OR owner_id=recipient)
          GROUP BY 1
        ) grouped;
        RETURN answer;
      END IF;
      IF action='settings' THEN
        IF s->>'role'<>'admin' THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
        RETURN alpha_registration.manage(p,actor);
      END IF;
      IF action IN ('configure','publish') THEN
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
        IF action='publish' THEN RETURN alpha_registration.manage(p,actor); END IF;
        SELECT * INTO cred FROM alpha_cloud.credentials WHERE kind=service FOR UPDATE;
        IF NOT FOUND OR jsonb_typeof(p->'model') IS DISTINCT FROM 'string'
           OR (p->>'model') COLLATE "C" !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
           OR NOT p ? 'sealed' OR jsonb_typeof(p->'sealed') NOT IN ('string','null') THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        IF cred.legacy_mode THEN
          -- A downgrade cannot attach the v2 key to the old hardcoded host
          -- or discard it by overwriting a configuration #69 cannot see.
          IF cred.envelope_version<>1 OR p ? 'api_url' OR p ? 'price_confirmed' THEN
            RETURN jsonb_build_object('error','SERVICE_DISABLED');
          END IF;
          destination := cred.api_url;
        ELSIF jsonb_typeof(p->'api_url') IS DISTINCT FROM 'string'
            OR jsonb_typeof(p->'price_confirmed') IS DISTINCT FROM 'boolean' THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        hostname := split_part(destination,'/',3);
        IF length(destination)>512 OR length(hostname)>253
           OR split_part(destination,'/',1)<>(CASE service WHEN 'ai' THEN 'https:' ELSE 'wss:' END)
           OR destination COLLATE "C" !~ '^(wss|https)://[a-z0-9.-]+/[A-Za-z0-9._~:-]+(/[A-Za-z0-9._~:-]+)*$'
           OR destination ~ '/[.]{1,2}(/|$)'
           OR hostname COLLATE "C" !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$'
           OR hostname ~ '[.](localhost|local|internal|localdomain|lan|home|corp|invalid|test|onion|arpa)$' THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        preset := (service='ai' AND destination='https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
                   AND p->>'model' IN ('qwen-plus','qwen-flash'))
               OR (service='asr' AND destination='wss://dashscope.aliyuncs.com/api-ws/v1/inference'
                   AND p->>'model' IN ('fun-asr-realtime','fun-asr-realtime-2026-02-28'));
        IF NOT preset AND (cred.legacy_mode OR (p->>'sealed' IS NOT NULL
                            AND p->'price_confirmed' IS DISTINCT FROM 'true'::jsonb)) THEN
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
        UPDATE alpha_cloud.credentials SET revision=revision+1,model=p->>'model',sealed=p->>'sealed',
          api_url=destination,envelope_version=CASE WHEN cred.legacy_mode THEN 1 ELSE 2 END
          WHERE kind=service;
      END IF;
      IF action IN ('status','configure') THEN
        IF s->>'role'='student' AND to_regnamespace('alpha_registration') IS NOT NULL THEN
          policy := alpha_registration.manage('{"action":"guard"}'::jsonb,actor);
        END IF;
        SELECT jsonb_object_agg(kind,CASE WHEN legacy_mode AND envelope_version<>1 THEN
               jsonb_build_object('model',CASE kind WHEN 'ai' THEN 'qwen-plus' ELSE 'fun-asr-realtime' END,
                                  'revision',revision,'configured',false)
             ELSE jsonb_build_object('model',model,'revision',revision,'configured',sealed IS NOT NULL AND
                   (policy IS NULL OR ((policy->>(kind||'_enabled'))::boolean
                    AND (policy->>'cloud_month')::integer>0 AND (policy->>(kind||'_month'))::integer>0)),
                                     'api_url',api_url) END) INTO answer FROM alpha_cloud.credentials;
        RETURN answer;
      END IF;
      IF token IS NULL OR token !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
      END IF;
      SELECT * INTO cred FROM alpha_cloud.credentials WHERE kind=service FOR SHARE;
      IF NOT FOUND OR cred.sealed IS NULL OR (cred.legacy_mode AND cred.envelope_version<>1) THEN
        RETURN jsonb_build_object('error','SERVICE_DISABLED');
      END IF;
      IF cred.model IS DISTINCT FROM p->>'model' OR cred.revision IS DISTINCT FROM (p->>'revision')::bigint
         OR (action='begin' AND NOT cred.legacy_mode
             AND split_part(cred.api_url,'/',3) IS DISTINCT FROM p->>'host') THEN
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
      -- Keep ledger writes serialized against the current PR-11a billing period.
      budget := alpha_cloud.limits(room,month_at,day_at);
      IF budget IS NULL THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
      -- Cloud-only installations retain the original ceilings until the
      -- registration schema is installed. Never bypass a missing policy there.
      IF to_regnamespace('alpha_registration') IS NOT NULL THEN
        policy := alpha_registration.manage('{"action":"guard"}'::jsonb,actor);
        IF (policy->>(service||'_enabled'))::boolean IS DISTINCT FROM true THEN
          RETURN jsonb_build_object('error','SERVICE_DISABLED');
        END IF;
      END IF;
      IF budget->>'gate' IS NULL OR (action IN ('advance','recheck')
          AND budget->>'gate' IS DISTINCT FROM p->>'gate') THEN
        RETURN jsonb_build_object('error','SERVICE_DISABLED');
      END IF;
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
        -- A familiar model name at another service is not a Beijing tariff.
        risk := CASE WHEN cred.model='qwen-flash' AND
          cred.api_url='https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
          THEN 1270580 ELSE 5082317 END;
      END IF;
      -- V2 has no per-user limits. Both versions enforce the shared budget,
      -- including unresolved and active work. Replace this stream's old hold
      -- with its cumulative hold rather than counting the same audio twice.
      SELECT coalesce(sum(risk_microyuan),0),
             coalesce(sum(risk_microyuan) FILTER (WHERE kind=service),0),
             coalesce(sum(units) FILTER (WHERE kind=service AND day_start=day_at),0)
        INTO total,pool,site_daily FROM alpha_cloud.requests
        WHERE month_start=month_at AND operation_id<>op;
      IF cred.legacy_mode THEN
        SELECT coalesce(sum(units),0),coalesce(sum(units) FILTER (WHERE day_start=day_at),0)
          INTO personal,daily FROM alpha_cloud.requests
          WHERE month_start=month_at AND kind=service AND owner_id=actor AND operation_id<>op;
        IF (service='asr' AND (
              (personal+amount)*1000>coalesce((budget->'quotas'->>'asr_month_ms')::bigint,43200000)
              OR (daily+amount)*1000>coalesce((budget->'quotas'->>'asr_day_ms')::bigint,10800000)))
           OR (service='ai' AND personal+1>coalesce((budget->'quotas'->>'interactive_month_count')::bigint,20)) THEN
          RETURN jsonb_build_object('error','QUOTA_EXCEEDED');
        END IF;
      END IF;
      IF (service='asr' AND site_daily+amount>nullif((policy->>'asr_minutes')::bigint,0)*60)
         OR (service='ai' AND site_daily+amount>nullif((policy->>'ai_requests')::bigint,0)) THEN
        RETURN jsonb_build_object('error','QUOTA_EXCEEDED');
      END IF;
      IF total+risk+(budget->>'risk')::numeric>
            least(400000000,(policy->>'cloud_month')::numeric*1000000,
                  (budget->>'budget_microyuan')::numeric-(budget->>'safety_microyuan')::numeric)
         OR pool+risk+coalesce((budget->'pool_risk'->>service)::numeric,0)>
            least((budget->'pools'->>service)::numeric,(policy->>(service||'_month'))::numeric*1000000,
                  CASE service WHEN 'asr' THEN 160000000 ELSE 105000000 END)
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
      RETURN jsonb_build_object('sealed',cred.sealed,'gate',budget->>'gate',
                                'api_url',cred.api_url,'envelope_version',cred.envelope_version);
    END $access$
  $ddl$;
  ALTER FUNCTION alpha_cloud.access(jsonb) OWNER TO classroom_web_session_writer;
  REVOKE ALL ON FUNCTION alpha_cloud.access(jsonb) FROM PUBLIC;
  COMMENT ON FUNCTION alpha_cloud.access(jsonb) IS 'classroom-alpha-cloud-1';
  GRANT USAGE ON SCHEMA alpha_cloud TO classroom_text_gateway;
  GRANT EXECUTE ON FUNCTION alpha_cloud.access(jsonb) TO classroom_text_gateway;
END $install$;
