-- Run under the site's maintenance lock, in the same transaction as offline.sql.
-- SET LOCAL classroom.alpha_manage = 'rollback' removes only this release's grants.
DO $manage$
DECLARE
  old oid := to_regprocedure('billing_api.alpha_manage(jsonb)');
  direction text := coalesce(nullif(current_setting('classroom.alpha_manage',true),''),'upgrade');
  writer oid := 'classroom_web_session_writer'::regrole;
  gateway oid := 'classroom_text_gateway'::regrole;
  revision text := 'classroom-admin-0.4.0-sql-6';
BEGIN
  IF current_database() <> 'classroom_text' OR direction NOT IN ('upgrade','rollback')
     OR public.classroom_web_schema_revision() IS DISTINCT FROM '0029_admin_seat'
     OR obj_description(to_regprocedure('billing_api.apply_admin(jsonb)'),'pg_proc') IS DISTINCT FROM revision
     OR obj_description(to_regprocedure('billing_api.adjust_quota(uuid,uuid,uuid,bigint,text)'),'pg_proc')
        IS DISTINCT FROM revision
     OR NOT EXISTS (SELECT FROM pg_roles WHERE oid=writer AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
     OR NOT EXISTS (SELECT FROM pg_roles WHERE oid=gateway AND rolcanlogin AND NOT rolinherit
       AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
     OR EXISTS (SELECT FROM pg_auth_members WHERE member=gateway)
     OR NOT has_schema_privilege(gateway,'billing_api','USAGE')
     OR has_schema_privilege(gateway,'billing_api','CREATE')
     OR NOT has_function_privilege(gateway,'billing_api.read_admin(jsonb)','EXECUTE')
     OR NOT has_function_privilege(gateway,'billing_api.installation_id()','EXECUTE')
     OR has_function_privilege(gateway,'billing_api.apply_admin(jsonb)','EXECUTE')
     OR has_function_privilege(gateway,'billing_api.issue_admin_proof(jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'alpha management prerequisites not met';
  END IF;
  IF old IS NOT NULL AND NOT EXISTS (
    SELECT FROM pg_proc p WHERE p.oid=old AND p.proowner=writer AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog']
      AND obj_description(p.oid,'pg_proc')='classroom-alpha-manage-1'
  ) THEN
    RAISE EXCEPTION 'unrecognized alpha management function';
  END IF;
  IF direction='rollback' THEN
    IF old IS NOT NULL THEN
      DROP FUNCTION billing_api.alpha_manage(jsonb);
      REVOKE EXECUTE ON FUNCTION public.classroom_web_beta_password_pending() FROM classroom_web_session_writer;
    END IF;
    RETURN;
  END IF;

  -- Only this new function needs the existing one-way first-password check.
  -- Refuse to claim ownership of a previously granted privilege on rollback.
  IF old IS NULL AND has_function_privilege(writer,'public.classroom_web_beta_password_pending()','EXECUTE') THEN
    RAISE EXCEPTION 'unexpected existing alpha management privilege';
  END IF;
  GRANT EXECUTE ON FUNCTION public.classroom_web_beta_password_pending() TO classroom_web_session_writer;
  EXECUTE $ddl$
    CREATE OR REPLACE FUNCTION billing_api.alpha_manage(p jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    DECLARE
      action text := p->>'purpose';
      mode text := p->>'mode';
      b jsonb := p->'body';
      actor uuid;
      verified jsonb;
      op uuid;
      target uuid;
      student uuid;
      recipient record;
      unit text;
      requested timestamptz;
      answer jsonb;
    BEGIN
      IF action IS NULL OR action NOT IN ('adminUpdateUser','adminAdjustQuota')
         OR mode IS NULL OR mode NOT IN ('issue_admin_proof','apply_admin') THEN
        RETURN jsonb_build_object('error','FORBIDDEN');
      END IF;
      SELECT owner_id INTO actor FROM public.auth_sessions
        WHERE token_hash=p->>'token_hash' AND role='admin' AND mfa_level='totp' AND revoked_at IS NULL;
      IF actor IS NULL THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
      PERFORM set_config('app.owner_id',actor::text,true);
      IF public.classroom_web_beta_password_pending() IS DISTINCT FROM false THEN
        RETURN jsonb_build_object('error','FORBIDDEN');
      END IF;
      target := (p->>'target_id')::uuid;
      IF target IS NULL OR (action='adminAdjustQuota') IS DISTINCT FROM (target=actor) THEN
        RETURN jsonb_build_object('error','FORBIDDEN');
      END IF;
      IF mode='issue_admin_proof' THEN
        IF action='adminUpdateUser' AND NOT EXISTS (
          SELECT FROM public.users WHERE id=target AND role='student' AND deleted_at IS NULL
        ) THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
        RETURN billing_api.issue_admin_proof(p-'mode');
      END IF;

      IF jsonb_typeof(b) IS DISTINCT FROM 'object' OR jsonb_typeof(b->'reason') IS DISTINCT FROM 'string'
         OR length(btrim(b->>'reason'))=0 OR length(b->>'reason')>500 THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
      END IF;
      -- Match apply_admin's lock order before checking the recipient. That
      -- function still verifies the live session, proof, receipt and revision.
      IF action='adminUpdateUser' THEN
        IF b - ARRAY['status','base_revision','reason'] <> '{}'::jsonb
           OR coalesce(b->>'status','') NOT IN ('active','disabled')
           OR jsonb_typeof(b->'base_revision') IS DISTINCT FROM 'number'
           OR b->>'base_revision' !~ '^[1-9][0-9]{0,15}$' OR (b->>'base_revision')::numeric>9007199254740991 THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        student := target;
        PERFORM id FROM public.users WHERE id IN (actor,student) ORDER BY id FOR UPDATE;
      ELSE
        IF b - ARRAY['user_id','bucket_kind','period_start','additional_units','reason'] <> '{}'::jsonb
           OR coalesce(b->>'bucket_kind','') NOT IN ('asr_month_ms','asr_day_ms','retranscribe_month_ms',
                                                     'interactive_month_count','summary_month_count')
           OR jsonb_typeof(b->'additional_units') IS DISTINCT FROM 'number'
           OR b->>'additional_units' !~ '^[1-9][0-9]{0,15}$'
           OR (b->>'additional_units')::numeric>9007199254740991 THEN
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
        student := (b->>'user_id')::uuid;
        IF student IS NULL OR student=actor THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
        PERFORM billing_api.lock_quota_users(p->>'token_hash',student);
        unit := CASE WHEN b->>'bucket_kind'='asr_day_ms' THEN 'day' ELSE 'month' END;
        requested := (b->>'period_start')::timestamptz;
      END IF;
      SELECT role,state,deleted_at INTO recipient FROM public.users WHERE id=student;
      IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
      IF recipient.role IS DISTINCT FROM 'student' THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
      IF recipient.deleted_at IS NOT NULL OR recipient.state NOT IN ('active','disabled') THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
      END IF;
      IF action='adminAdjustQuota' THEN
        -- Take the same users -> device/session -> operation locks as apply_admin.
        -- A concurrent commit must be visible before deciding this is a new write.
        verified := identity_api.validate_session(jsonb_build_object('token_hash',p->>'token_hash','touch',false));
        IF verified->>'owner_id' IS DISTINCT FROM actor::text OR verified->>'role' IS DISTINCT FROM 'admin'
           OR verified->>'mfa_level' IS DISTINCT FROM 'totp' THEN
          RETURN jsonb_build_object('error','FORBIDDEN');
        END IF;
        op := (p->>'operation_key')::uuid;
        IF op IS NULL THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
        IF billing_api.lock_adjustment_key(actor,op) THEN
          -- Immutable audit exists. The pinned function requires its matching
          -- receipt, commitment and valid proof; it cannot add units again.
          -- The current quota projection still denies disabled recipients.
          RETURN billing_api.apply_admin(p-'mode');
        END IF;
        IF recipient.state<>'active' OR requested IS DISTINCT FROM
           (date_trunc(unit,clock_timestamp() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai') THEN
          -- Preserve the original ambiguous-result contract for a receipt
          -- without its ledger, including legacy session-scoped receipts.
          IF EXISTS (SELECT FROM public.preauth_receipts r WHERE r.operation=action AND r.operation_key=op
                     AND (r.context_hash=actor::text OR EXISTS (SELECT FROM public.auth_sessions s
                          WHERE s.owner_id=actor AND s.token_hash=r.context_hash))) THEN
            RETURN jsonb_build_object('error','RESULT_UNKNOWN');
          END IF;
          RETURN jsonb_build_object('error','VALIDATION_FAILED');
        END IF;
      END IF;
      answer := billing_api.apply_admin(p-'mode');
      -- Waiting for a locked quota row may have crossed midnight. Raising
      -- inside the exception block rolls back any adjustment and its receipt.
      IF action='adminAdjustQuota' AND requested IS DISTINCT FROM
         (date_trunc(unit,clock_timestamp() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai') THEN
        RAISE EXCEPTION 'quota period changed' USING ERRCODE='22007';
      END IF;
      RETURN answer;
    EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
      RETURN jsonb_build_object('error','VALIDATION_FAILED');
    END $fn$
  $ddl$;
  ALTER FUNCTION billing_api.alpha_manage(jsonb) OWNER TO classroom_web_session_writer;
  COMMENT ON FUNCTION billing_api.alpha_manage(jsonb) IS 'classroom-alpha-manage-1';
  REVOKE ALL ON FUNCTION billing_api.alpha_manage(jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION billing_api.alpha_manage(jsonb) TO classroom_text_gateway;
END $manage$;
