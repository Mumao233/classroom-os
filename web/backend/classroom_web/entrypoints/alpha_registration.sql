-- Installed transactionally only in the isolated Alpha deployment. The old
-- invitation service, the billing stage and its registration switch stay off.
CREATE ROLE classroom_alpha_signup_writer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE SCHEMA alpha_registration AUTHORIZATION classroom_alpha_signup_writer;
REVOKE ALL ON SCHEMA alpha_registration FROM PUBLIC;
GRANT USAGE ON SCHEMA alpha_registration TO classroom_text_gateway;
GRANT USAGE ON SCHEMA public, identity_control TO classroom_alpha_signup_writer;

-- Keep the 10-person billing stage for accounting; count every activation.
-- The separate text_only_identity_capacity constraint still blocks invitations.
ALTER TABLE public.identity_capacity DROP CONSTRAINT ck_identity_capacity_count;
ALTER TABLE public.identity_capacity ADD CONSTRAINT ck_identity_capacity_count
  CHECK (activated_count >= 0 AND (activated_count <= max_active_users OR NOT registration_enabled));
GRANT SELECT(id, activated_count, registration_enabled, max_active_users, revision),
  UPDATE(activated_count,revision,updated_at) ON public.identity_capacity TO classroom_alpha_signup_writer;
CREATE POLICY alpha_signup_capacity ON public.identity_capacity TO classroom_alpha_signup_writer
  USING (id=1 AND NOT registration_enabled AND max_active_users=10)
  WITH CHECK (id=1 AND NOT registration_enabled AND max_active_users=10);

-- A disabled student already consumed an activation. Restore must work even with
-- more than ten students. Preserve every other check and the original definer.
GRANT SELECT(activated_count) ON public.identity_capacity TO classroom_web_session_writer;
DO $restore$
DECLARE
  original text;
  before_rule text := 'IF identity_api.admission_used(capacity) >= capacity THEN';
  after_rule text := 'IF identity_api.admission_used(capacity) >= greatest(capacity,(SELECT activated_count FROM public.identity_capacity WHERE id=1)) THEN';
BEGIN
  SELECT pg_get_functiondef(oid) INTO STRICT original FROM pg_proc
    WHERE oid='billing_api.admin_user_state(uuid,jsonb)'::regprocedure
      AND proowner='classroom_web_session_writer'::regrole AND NOT prosecdef;
  IF cardinality(string_to_array(original,before_rule))<>2 THEN
    RAISE EXCEPTION 'unexpected account restoration gate';
  END IF;
  EXECUTE replace(original,before_rule,after_rule);
END $restore$;

GRANT INSERT(id,created_at,updated_at,normalized_email,password_hash,role,state,email_verified_at)
  ON public.users TO classroom_alpha_signup_writer;
CREATE POLICY alpha_signup_user ON public.users FOR INSERT TO classroom_alpha_signup_writer
  WITH CHECK (role='student' AND state='active' AND deleted_at IS NULL AND email_verified_at IS NOT NULL
    AND length(normalized_email) BETWEEN 3 AND 254 AND password_hash LIKE '$argon2id$%');
GRANT INSERT(user_id,issued_at,changed_at) ON identity_control.beta_issuance TO classroom_alpha_signup_writer;
GRANT INSERT(id,created_at,subject_user_id,action) ON public.identity_audit TO classroom_alpha_signup_writer;
CREATE POLICY alpha_signup_audit ON public.identity_audit FOR INSERT TO classroom_alpha_signup_writer
  WITH CHECK (action='account_activated' AND subject_user_id IS NOT NULL);
GRANT INSERT(id,created_at,user_id,kind) ON public.identity_events TO classroom_alpha_signup_writer;
CREATE POLICY alpha_signup_event ON public.identity_events FOR INSERT TO classroom_alpha_signup_writer
  WITH CHECK (kind='account_activated');

CREATE TABLE alpha_registration.settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  email_day integer NOT NULL DEFAULT 5 CHECK(email_day BETWEEN 1 AND 100),
  ip_hour integer NOT NULL DEFAULT 10 CHECK(ip_hour BETWEEN 1 AND 1000),
  site_day integer NOT NULL DEFAULT 20 CHECK(site_day BETWEEN 1 AND 10000),
  site_total bigint NOT NULL DEFAULT 200 CHECK(site_total BETWEEN 1 AND 1000000000),
  sent_total bigint NOT NULL DEFAULT 0 CHECK(sent_total>=0)
);
INSERT INTO alpha_registration.settings(singleton) VALUES(true);
CREATE TABLE alpha_registration.codes (
  operation uuid PRIMARY KEY,
  email_key text NOT NULL CHECK(email_key ~ '^[a-f0-9]{64}$'),
  ip_key text NOT NULL CHECK(ip_key ~ '^[a-f0-9]{64}$'),
  proof text NOT NULL CHECK(proof ~ '^[a-f0-9]{64}$'),
  gate text NOT NULL,
  issued_at timestamptz NOT NULL,
  state text NOT NULL CHECK(state IN ('pending','sent','closed')),
  attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5)
);
CREATE UNIQUE INDEX one_live_signup ON alpha_registration.codes(email_key) WHERE state <> 'closed';
CREATE INDEX signup_time ON alpha_registration.codes(issued_at);
CREATE TABLE alpha_registration.attempts (
  operation uuid PRIMARY KEY,
  ip_key text NOT NULL CHECK(ip_key ~ '^[a-f0-9]{64}$'),
  request_key text NOT NULL CHECK(request_key ~ '^[a-f0-9]{64}$'),
  attempted_at timestamptz NOT NULL
);
CREATE INDEX signup_attempt_source ON alpha_registration.attempts(ip_key,attempted_at);
CREATE TABLE alpha_registration.consents (
  owner_id uuid PRIMARY KEY REFERENCES public.users(id),
  accepted_at timestamptz NOT NULL,
  version text NOT NULL CHECK(version='alpha-privacy-v1')
);
ALTER TABLE alpha_registration.settings OWNER TO classroom_alpha_signup_writer;
ALTER TABLE alpha_registration.codes OWNER TO classroom_alpha_signup_writer;
ALTER TABLE alpha_registration.attempts OWNER TO classroom_alpha_signup_writer;
ALTER TABLE alpha_registration.consents OWNER TO classroom_alpha_signup_writer;
REVOKE ALL ON ALL TABLES IN SCHEMA alpha_registration FROM PUBLIC, classroom_text_gateway;

-- Keep an activation atomic with recovery closing the gate or advancing its
-- witness. Only the existing eraser has the required lock privileges. Do not
-- give the signup writer or web login any direct access to those tables.
CREATE FUNCTION alpha_registration.lock_admission() RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $gate$
BEGIN
  LOCK TABLE pr11c_feedback.deletion_admission, pr11c_feedback.deletion_witness IN SHARE MODE;
  RETURN (/*ADMISSION*/);
END $gate$;
ALTER FUNCTION alpha_registration.lock_admission() OWNER TO classroom_web_eraser;
REVOKE ALL ON FUNCTION alpha_registration.lock_admission() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alpha_registration.lock_admission() TO classroom_alpha_signup_writer;

CREATE FUNCTION alpha_registration.access(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $access$
DECLARE
  cfg alpha_registration.settings%ROWTYPE;
  challenge alpha_registration.codes%ROWTYPE;
  action text := p->>'action';
  operation_id uuid := (p->>'operation')::uuid;
  recipient text := p->>'email_key';
  source_key text := p->>'ip_key';
  moment timestamptz;
  uid uuid;
  refusal jsonb := '{"error":"INVALID_CODE"}';
  limited jsonb := '{"error":"RATE_LIMITED"}';
  unavailable jsonb := '{"error":"SERVICE_DISABLED"}';
BEGIN
  IF session_user<>'classroom_text_gateway' THEN RETURN unavailable; END IF;
  IF action='status' THEN
    RETURN jsonb_build_object('enabled',EXISTS (
      SELECT FROM alpha_registration.settings WHERE singleton AND enabled AND sent_total<site_total
        AND (SELECT count(*) FROM alpha_registration.codes
             WHERE issued_at>statement_timestamp()-interval '24 hours')<site_day
    ));
  END IF;
  -- All decisions (including the operator's off switch) serialize here.
  -- No transaction spans mail delivery or Argon2 work.
  SELECT * INTO STRICT cfg FROM alpha_registration.settings WHERE singleton FOR UPDATE;
  IF NOT cfg.enabled OR p->>'gate' IS NULL
      OR alpha_registration.lock_admission() IS DISTINCT FROM p->>'gate' THEN RETURN unavailable; END IF;
  moment:=clock_timestamp();
  IF operation_id IS NULL OR recipient IS NULL OR source_key IS NULL
      OR recipient !~ '^[a-f0-9]{64}$' OR source_key !~ '^[a-f0-9]{64}$' THEN RETURN refusal; END IF;
  IF action='reserve' THEN
    DELETE FROM alpha_registration.codes WHERE issued_at <= moment - interval '24 hours';
    IF cfg.sent_total>=cfg.site_total OR EXISTS (SELECT FROM alpha_registration.codes WHERE operation=operation_id
        OR (email_key=recipient AND issued_at>moment-interval '60 seconds'))
      OR (SELECT count(*) FROM alpha_registration.codes WHERE email_key=recipient)>=cfg.email_day
      OR (SELECT count(*) FROM alpha_registration.codes
            WHERE ip_key=source_key AND issued_at>moment-interval '1 hour')>=cfg.ip_hour
      OR (SELECT count(*) FROM alpha_registration.codes)>=cfg.site_day THEN RETURN limited; END IF;
    IF EXISTS (SELECT FROM alpha_registration.codes WHERE email_key=recipient AND proof=p->>'proof') THEN
      RETURN '{"error":"COLLISION"}'::jsonb;
    END IF;
    UPDATE alpha_registration.codes SET state='closed' WHERE email_key=recipient AND state<>'closed';
    INSERT INTO alpha_registration.codes(operation,email_key,ip_key,proof,gate,issued_at,state)
      VALUES(operation_id,recipient,source_key,p->>'proof',p->>'gate',moment,'pending');
    -- Charge before contacting mail transport. Timeouts and expired codes
    -- must not release a slot from the independent lifetime allowance.
    UPDATE alpha_registration.settings SET sent_total=sent_total+1 WHERE singleton;
    RETURN '{}'::jsonb;
  ELSIF action='delivered' THEN
    UPDATE alpha_registration.codes SET state='sent'
      WHERE operation=operation_id AND email_key=recipient AND ip_key=source_key AND state='pending' AND gate=p->>'gate'
        AND issued_at<=moment AND issued_at>moment-interval '10 minutes';
    IF NOT FOUND THEN RETURN unavailable; END IF;
    RETURN '{}'::jsonb;
  ELSIF action='verify' THEN
    DELETE FROM alpha_registration.attempts WHERE attempted_at <= moment - interval '10 minutes';
    IF (SELECT count(*) FROM alpha_registration.attempts WHERE ip_key=source_key)>=30
       OR (SELECT count(*) FROM alpha_registration.attempts)>=1000 THEN RETURN limited; END IF;
    INSERT INTO alpha_registration.attempts VALUES(operation_id,source_key,p->>'request_key',moment)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN refusal; END IF;
  ELSIF action IS DISTINCT FROM 'activate' OR NOT EXISTS (
    SELECT FROM alpha_registration.attempts WHERE operation=operation_id AND ip_key=source_key
      AND request_key=p->>'request_key' AND attempted_at>moment-interval '10 minutes'
  ) THEN RETURN refusal; END IF;

  SELECT * INTO challenge FROM alpha_registration.codes WHERE email_key=recipient AND state='sent' AND gate=p->>'gate'
    AND issued_at<=moment AND issued_at>moment-interval '10 minutes' AND attempts<5 FOR UPDATE;
  IF NOT FOUND THEN RETURN refusal; END IF;
  IF challenge.proof IS DISTINCT FROM p->>'proof' THEN
    IF action='verify' THEN
      UPDATE alpha_registration.codes SET attempts=attempts+1,
        state=CASE WHEN attempts>=4 THEN 'closed' ELSE state END WHERE operation=challenge.operation;
    END IF;
    RETURN refusal;
  END IF;
  IF action='verify' THEN RETURN jsonb_build_object('challenge',challenge.operation); END IF;
  IF challenge.operation IS DISTINCT FROM (p->>'challenge')::uuid
      OR p->>'privacy_version' IS DISTINCT FROM 'alpha-privacy-v1'
      OR p->'privacy_accepted' IS DISTINCT FROM 'true'::jsonb
      OR coalesce(p->>'phc','') !~ '^\$argon2id\$v=19\$m=65536,t=3,p=1\$[a-zA-Z0-9+/]{22}\$[a-zA-Z0-9+/]{43}$'
      OR coalesce(p->>'email','') !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN RETURN refusal; END IF;
  PERFORM id FROM public.identity_capacity WHERE id=1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing identity capacity'; END IF;
  moment:=clock_timestamp();
  IF challenge.issued_at>moment OR challenge.issued_at<=moment-interval '10 minutes' THEN RETURN refusal; END IF;
  UPDATE alpha_registration.codes SET state='closed' WHERE operation=challenge.operation;
  uid:=gen_random_uuid();
  INSERT INTO public.users(id,created_at,updated_at,normalized_email,password_hash,role,state,email_verified_at)
    VALUES(uid,moment,moment,p->>'email',p->>'phc','student','active',moment)
    ON CONFLICT DO NOTHING;
  -- An already registered mailbox receives the same reply, without any edit,
  -- password replacement, account recovery, privilege change or session grant.
  IF FOUND THEN
    INSERT INTO identity_control.beta_issuance(user_id,issued_at,changed_at) VALUES(uid,moment,moment);
    INSERT INTO alpha_registration.consents(owner_id,accepted_at,version) VALUES(uid,moment,p->>'privacy_version');
    INSERT INTO public.identity_audit(id,created_at,subject_user_id,action)
      VALUES(gen_random_uuid(),moment,uid,'account_activated');
    INSERT INTO public.identity_events(id,created_at,user_id,kind)
      VALUES(gen_random_uuid(),moment,uid,'account_activated');
    UPDATE public.identity_capacity SET activated_count=activated_count+1,
      revision=revision+1,updated_at=moment WHERE id=1;
    IF NOT FOUND THEN RAISE EXCEPTION 'identity activation unavailable'; END IF;
  END IF;
  RETURN '{"accepted":true}'::jsonb;
END $access$;
ALTER FUNCTION alpha_registration.access(jsonb) OWNER TO classroom_alpha_signup_writer;
COMMENT ON FUNCTION alpha_registration.access(jsonb) IS 'classroom-alpha-registration-1';
REVOKE ALL ON FUNCTION alpha_registration.access(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alpha_registration.access(jsonb) TO classroom_text_gateway;
