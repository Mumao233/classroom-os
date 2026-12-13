-- Install once as the trusted migrator, in one transaction on a dedicated
-- owner database. Both roles start without LOGIN or a password. Only the
-- operator may enable the first role temporarily, using an independent secret.
-- Before that, bind the verified owner in owner_bootstrap_authorization with
-- parameters (UUID, SHA-256 bytes of normalized UTF-8 email, expiry). Keep the
-- normal service stopped, registration off and all operator input private.
DO $guard$
BEGIN
  IF public.classroom_web_schema_revision() IS DISTINCT FROM '0029_admin_seat'
      OR EXISTS (SELECT FROM public.users)
      OR NOT EXISTS (SELECT FROM public.identity_capacity WHERE id=1 AND max_active_users=10
                     AND activated_count=0 AND NOT registration_enabled) THEN
    RAISE EXCEPTION 'first administrator setup unavailable';
  END IF;
END $guard$;

CREATE ROLE classroom_alpha_bootstrap NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 1;
CREATE ROLE classroom_alpha_bootstrap_writer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE classroom_alpha_bootstrap SET log_parameter_max_length=0;
ALTER ROLE classroom_alpha_bootstrap SET log_parameter_max_length_on_error=0;

CREATE TABLE identity_control.owner_bootstrap_authorization (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  user_id uuid NOT NULL,
  email_sha256 bytea NOT NULL CHECK(octet_length(email_sha256)=32),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '15 minutes')
);
REVOKE ALL ON identity_control.owner_bootstrap_authorization FROM PUBLIC;
GRANT USAGE ON SCHEMA public,identity_control,identity_api TO classroom_alpha_bootstrap_writer;
GRANT SELECT, UPDATE(consumed_at) ON identity_control.owner_bootstrap_authorization
  TO classroom_alpha_bootstrap_writer;
GRANT SELECT(id,max_active_users,activated_count,registration_enabled), UPDATE(id)
  ON public.identity_capacity TO classroom_alpha_bootstrap_writer;
CREATE POLICY bootstrap_lock ON public.identity_capacity TO classroom_alpha_bootstrap_writer
  USING (id=1) WITH CHECK (false);
GRANT SELECT(id), INSERT(id,normalized_email,password_hash,role,state,email_verified_at)
  ON public.users TO classroom_alpha_bootstrap_writer;
CREATE POLICY bootstrap_users ON public.users TO classroom_alpha_bootstrap_writer
  USING (true) WITH CHECK (role='admin' AND state='active' AND email_verified_at IS NOT NULL);
GRANT INSERT(id,owner_id,state,encrypted_seed,confirmed_at,last_accepted_step)
  ON public.mfa_credentials TO classroom_alpha_bootstrap_writer;
CREATE POLICY bootstrap_factor ON public.mfa_credentials FOR INSERT TO classroom_alpha_bootstrap_writer
  WITH CHECK (state='active' AND confirmed_at IS NOT NULL AND last_accepted_step>=0);
GRANT INSERT(id,actor_id,subject_id,action,target_id)
  ON identity_control.identity_control_audit TO classroom_alpha_bootstrap_writer;
CREATE POLICY bootstrap_audit ON identity_control.identity_control_audit FOR INSERT TO classroom_alpha_bootstrap_writer
  WITH CHECK (action='bootstrap_admin' AND actor_id=subject_id AND actor_id=target_id);

-- The trusted local CLI checks password policy and the TOTP before submitting
-- the hash and encrypted seed. No application login can call this function.
GRANT CREATE ON SCHEMA identity_api TO classroom_alpha_bootstrap_writer;
CREATE FUNCTION identity_api.bootstrap_owner(owner_uid uuid, address text, phc text, factor uuid,
                                            sealed_seed text, accepted_step bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $bootstrap$
DECLARE now_at timestamptz;
BEGIN
  IF session_user <> 'classroom_alpha_bootstrap'
      OR NOT EXISTS (SELECT FROM pg_roles r WHERE rolname=session_user AND rolcanlogin
          AND NOT (rolsuper OR rolbypassrls OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication)
          AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))
      OR owner_uid IS NULL OR factor IS NULL OR owner_uid=factor
      OR address IS NULL OR char_length(address) NOT BETWEEN 3 AND 254
      OR phc IS NULL OR phc NOT LIKE '$argon2id$v=19$m=65536,t=3,p=1$%' OR length(phc)>512
      OR sealed_seed IS NULL OR sealed_seed !~ '^[A-Za-z0-9+/]{80}$'
      OR accepted_step IS NULL THEN RETURN false; END IF;

  -- Registration and restoration take this same lock. Check emptiness after
  -- acquiring it. Re-read the clock after both waits, never at transaction start.
  PERFORM id FROM public.identity_capacity WHERE id=1 AND max_active_users=10
    AND activated_count=0 AND NOT registration_enabled FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT id FROM public.users) THEN RETURN false; END IF;
  PERFORM singleton FROM identity_control.owner_bootstrap_authorization
    WHERE singleton AND consumed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  now_at:=clock_timestamp();
  IF accepted_step NOT BETWEEN floor(extract(epoch FROM now_at)/30)-1
                           AND floor(extract(epoch FROM now_at)/30)+1 THEN RETURN false; END IF;
  UPDATE identity_control.owner_bootstrap_authorization SET consumed_at=now_at
    WHERE singleton AND user_id=owner_uid AND email_sha256=sha256(convert_to(address,'UTF8'))
      AND issued_at<=now_at AND now_at<expires_at AND consumed_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.users(id,normalized_email,password_hash,role,state,email_verified_at)
    VALUES(owner_uid,address,phc,'admin','active',now_at);
  INSERT INTO public.mfa_credentials(id,owner_id,state,encrypted_seed,confirmed_at,last_accepted_step)
    VALUES(factor,owner_uid,'active',sealed_seed,now_at,accepted_step);
  INSERT INTO identity_control.identity_control_audit(id,actor_id,subject_id,action,target_id)
    VALUES(gen_random_uuid(),owner_uid,owner_uid,'bootstrap_admin',owner_uid);
  RETURN true;
END $bootstrap$;
ALTER FUNCTION identity_api.bootstrap_owner(uuid,text,text,uuid,text,bigint)
  OWNER TO classroom_alpha_bootstrap_writer;
REVOKE CREATE ON SCHEMA identity_api FROM classroom_alpha_bootstrap_writer;
REVOKE ALL ON FUNCTION identity_api.bootstrap_owner(uuid,text,text,uuid,text,bigint) FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_api TO classroom_alpha_bootstrap;
GRANT EXECUTE ON FUNCTION identity_api.bootstrap_owner(uuid,text,text,uuid,text,bigint)
  TO classroom_alpha_bootstrap;
