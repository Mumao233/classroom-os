-- PR-12c. Offline upgrade only. Validate an isolated restore before maintenance.
-- Source SQL-5 7b98e274e66c8014c826b00f923abd2466a61e19
-- Target SQL-6 66939486694eced04ea69527b2eab645cf3f2695
-- Requires the 0029 migration, a trusted migrator, stopped writers, independent
-- verification of the target installation, the known SQL-5 DDL and its grants.
-- This single DO is atomic. The caller owns the outer migration lock and timeout.
DO $upgrade$
DECLARE
  adjust_oid oid := 'billing_api.adjust_quota(uuid,uuid,uuid,bigint,text)'::regprocedure;
  apply_oid oid := 'billing_api.apply_admin(jsonb)'::regprocedure;
  state_oid oid := 'billing_api.admin_user_state(uuid,jsonb)'::regprocedure;
  original_acl aclitem[];
  installation uuid;
BEGIN
  PERFORM pg_catalog.set_config('search_path','pg_catalog',true);
  IF public.classroom_web_schema_revision() IS DISTINCT FROM '0029_admin_seat'
     OR obj_description(adjust_oid,'pg_proc') IS DISTINCT FROM 'classroom-admin-0.4.0-sql-5'
     OR obj_description(apply_oid,'pg_proc') IS DISTINCT FROM 'classroom-admin-0.4.0-sql-5'
     OR row_security_active('public.quota_periods'::regclass)
     OR row_security_active('identity_control.identity_control_audit'::regclass) THEN
    RAISE EXCEPTION 'Unexpected schema, billing version or visibility';
  END IF;
  LOCK TABLE public.identity_capacity, public.quota_periods,
    identity_control.identity_control_audit IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT FROM public.quota_periods WHERE limit_value NOT BETWEEN 0 AND 9007199254740991)
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.quota_periods'::regclass
                    AND conname='quota_limit_safe_integer' AND contype='c' AND convalidated)
     OR EXISTS (SELECT FROM identity_control.identity_control_audit WHERE action='bootstrap_admin') THEN
    RAISE EXCEPTION 'Unexpected billing constraint, quota value or historical owner marker';
  END IF;
  IF EXISTS (
    SELECT FROM (VALUES
      ('billing_api.adjust_quota(uuid,uuid,uuid,bigint,text)','classroom_billing_control',true,
       'da2fb3a5de1343f250f7f209cbb50b087941b6d85bd0a4d21e48ac775c2b622a'),
      ('billing_api.apply_admin(jsonb)','classroom_web_session_writer',true,
       'f1e4026a7cfdcbcc31c2728c25c6b8a019c1787600b40a90a3c485d0b360aecd'),
      ('billing_api.admin_user_state(uuid,jsonb)','classroom_web_session_writer',false,
       'df1c05985396457cbb443ed112c951b62c698c41063c668069ed53a92ecdd87a'),
      ('identity_api.admission_used(integer)','classroom_web_session_writer',true,
       'e973ce30f687bd869b6a90fa56d7414051f0e05ec667929da7a7cdaab82688af')
    ) AS expected(signature,owner_name,definer,body_sha256)
    LEFT JOIN pg_proc p ON p.oid=to_regprocedure(expected.signature)
    WHERE p.oid IS NULL OR pg_get_userbyid(p.proowner)::text IS DISTINCT FROM expected.owner_name
      OR p.prosecdef IS DISTINCT FROM expected.definer
      OR encode(sha256(convert_to(replace(p.prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex')
         IS DISTINCT FROM expected.body_sha256
  ) THEN RAISE EXCEPTION 'Unverified billing or admission function'; END IF;
  SELECT proacl INTO STRICT original_acl FROM pg_proc WHERE oid=state_oid;
  installation := billing_api.installation_id();
  IF installation IS NULL THEN RAISE EXCEPTION 'Missing billing installation'; END IF;

CREATE OR REPLACE FUNCTION billing_api.admin_user_state(target uuid, patch jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $f$
DECLARE u record; capacity integer;
BEGIN
  SELECT id,revision,created_at,updated_at,role,state,normalized_email,profile,email_verified_at,password_hash IS NOT NULL AS has_password,
    deleted_at,security_epoch INTO u FROM public.users WHERE id=target FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.pending_registrations WHERE id=target AND consumed_at IS NULL
               AND expires_at>clock_timestamp()) THEN RETURN jsonb_build_object('error','VALIDATION_FAILED');END IF;
    RETURN jsonb_build_object('error','NOT_FOUND');
  END IF;
  IF u.state IN ('erasing','erased') OR u.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('error','GONE');END IF;
  IF u.normalized_email IS NULL THEN RETURN jsonb_build_object('error','NOT_FOUND');END IF;
  IF patch IS NOT NULL THEN
    IF (patch->>'base_revision')::bigint IS DISTINCT FROM u.revision THEN
      RETURN jsonb_build_object('error','REVISION_CONFLICT','current_revision',u.revision);END IF;
    IF u.email_verified_at IS NULL OR NOT u.has_password OR patch->>'status' IS NULL OR patch->>'status' NOT IN ('active','disabled') THEN
      RETURN jsonb_build_object('error','VALIDATION_FAILED');END IF;
    IF u.state='disabled' AND patch->>'status'='active' THEN
      -- Registration uses the same singleton. Read current occupancy after the lock
      -- is acquired; restoring an existing account does not consume a new activation.
      SELECT max_active_users INTO STRICT capacity FROM public.identity_capacity WHERE id=1 FOR UPDATE;
      IF identity_api.admission_used(capacity) >= capacity THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');END IF;
    END IF;
    UPDATE public.users SET state=patch->>'status', revision=revision+1, updated_at=clock_timestamp(),
      security_epoch=security_epoch+CASE WHEN patch->>'status'='disabled' THEN 1 ELSE 0 END
      WHERE id=target RETURNING state,revision,updated_at,security_epoch INTO u.state,u.revision,u.updated_at,u.security_epoch;
    IF u.state='disabled' THEN
      PERFORM identity_api.revoke_derived(target);
      INSERT INTO identity_control.identity_revocation_notices(id,subject_id,security_epoch)
        VALUES(gen_random_uuid(),target,u.security_epoch);
    END IF;
  END IF;
  RETURN jsonb_build_object('id',u.id,'revision',u.revision,'created_at',u.created_at,'updated_at',u.updated_at,
    'role',u.role,'status',u.state,'email',u.normalized_email,'nickname',coalesce(u.profile->>'nickname',''),
    'school',coalesce(u.profile->>'school',''),'major',coalesce(u.profile->>'major',''),
    'mfa_enabled',EXISTS(SELECT 1 FROM public.mfa_credentials WHERE owner_id=target AND state='active'));
END $f$;

  IF NOT EXISTS (
    SELECT FROM pg_proc WHERE oid=state_oid AND proacl IS NOT DISTINCT FROM original_acl
      AND pg_get_userbyid(proowner)='classroom_web_session_writer' AND NOT prosecdef
      AND encode(sha256(convert_to(replace(prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex')
          ='a3991119af031168ffbf135df8f17c1ba4b9094b5f9b3f06f4446c1d02a70944'
  ) OR billing_api.installation_id() IS DISTINCT FROM installation THEN
    RAISE EXCEPTION 'Unexpected function identity, ACL, content or installation';
  END IF;
  COMMENT ON FUNCTION billing_api.adjust_quota(uuid,uuid,uuid,bigint,text) IS 'classroom-admin-0.4.0-sql-6';
  COMMENT ON FUNCTION billing_api.apply_admin(jsonb) IS 'classroom-admin-0.4.0-sql-6';
END $upgrade$;
