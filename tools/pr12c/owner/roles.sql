-- Only the new, dedicated owner-preview database. Run once under the migration
-- lock, inside a single transaction. No LOGIN, passwords or application users.
DO $gate$
BEGIN
  IF current_database() <> 'classroom_alpha'
     OR current_setting('server_version_num')::int NOT BETWEEN 170000 AND 179999
     OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)
     OR public.classroom_web_schema_revision() IS DISTINCT FROM '0029_admin_seat'
     OR EXISTS (SELECT FROM public.users)
     OR NOT EXISTS (SELECT FROM public.identity_capacity WHERE id=1 AND max_active_users=10
                    AND activated_count=0 AND NOT registration_enabled)
     OR billing_api.lock_switches()->'flags' IS DISTINCT FROM
       '{"billing":false,"registration":false,"new_capture":false,"asr_streaming":false,
         "asr_filetrans":false,"ai_interaction":false,"ai_summary":false}'::jsonb
     OR obj_description('billing_api.apply_admin(jsonb)'::regprocedure, 'pg_proc')
          IS DISTINCT FROM 'classroom-admin-0.4.0-sql-6'
     OR obj_description('billing_api.adjust_quota(uuid,uuid,uuid,bigint,text)'::regprocedure, 'pg_proc')
          IS DISTINCT FROM 'classroom-admin-0.4.0-sql-6' THEN
    RAISE EXCEPTION 'owner role provisioning refused';
  END IF;
END $gate$;

-- Dedicated cluster, after checking all role names are unused. The role defaults
-- below never confer admin rights, regardless of the deployment operator.
CREATE ROLE classroom_alpha_runtime NOLOGIN INHERIT CONNECTION LIMIT 2;
CREATE ROLE classroom_alpha_deletion NOLOGIN INHERIT CONNECTION LIMIT 4;
CREATE ROLE classroom_alpha_session NOLOGIN NOINHERIT CONNECTION LIMIT 2;
CREATE ROLE classroom_alpha_verifier NOLOGIN NOINHERIT CONNECTION LIMIT 2;
CREATE ROLE classroom_alpha_period NOLOGIN NOINHERIT CONNECTION LIMIT 1;
CREATE ROLE classroom_alpha_checkpoint NOLOGIN NOINHERIT CONNECTION LIMIT 1;
DO $privacy$
DECLARE principal text;
BEGIN
  FOREACH principal IN ARRAY ARRAY['classroom_alpha_runtime','classroom_alpha_deletion',
       'classroom_alpha_session','classroom_alpha_verifier','classroom_alpha_period','classroom_alpha_checkpoint']
  LOOP
    EXECUTE format('ALTER ROLE %I SET log_parameter_max_length=0',principal);
    EXECUTE format('ALTER ROLE %I SET log_parameter_max_length_on_error=0',principal);
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I',current_database(),principal);
  END LOOP;
END $privacy$;

GRANT classroom_web_runtime TO classroom_alpha_runtime;
GRANT classroom_web_deletion_worker TO classroom_alpha_deletion;
GRANT USAGE ON SCHEMA identity_api TO classroom_alpha_session, classroom_alpha_verifier;
GRANT EXECUTE ON FUNCTION identity_api.locate_auth(jsonb),identity_api.verify_auth(jsonb),
    identity_api.verify_factor(jsonb) TO classroom_alpha_verifier;
GRANT EXECUTE ON FUNCTION identity_api.validate_session(jsonb),identity_api.establish_session(jsonb),
    identity_api.protocol_context(jsonb),identity_api.revoke_session(jsonb),identity_api.issue_reauth(jsonb),
    identity_api.apply_account_change(jsonb),identity_api.manage_email_action(jsonb),
    identity_api.list_security_context(jsonb),identity_api.redeem_auto_recovery(jsonb),
    identity_api.manage_ws_ticket(jsonb),identity_api.authentication_budget(jsonb),
    identity_api.issue_control_reauth(jsonb),identity_api.verify_control_bridge(jsonb),
    identity_api.queue_auth_mail(jsonb) TO classroom_alpha_session;

-- These two maintenance principals are never loaded by HTTP. Narrow the
-- per-database grant on a fresh owner deployment only. No global role changes.
GRANT USAGE ON SCHEMA billing_api TO classroom_alpha_period;
GRANT EXECUTE ON FUNCTION billing_api.maintain_period(uuid) TO classroom_alpha_period;
GRANT USAGE ON SCHEMA public TO classroom_alpha_checkpoint;
REVOKE EXECUTE ON FUNCTION public.classroom_web_state_ledger_witness(bigint,text)
    FROM classroom_web_deletion_worker;
GRANT EXECUTE ON FUNCTION public.classroom_web_state_ledger_witness(bigint,text),
    public.classroom_web_ledger_witness() TO classroom_alpha_checkpoint;
