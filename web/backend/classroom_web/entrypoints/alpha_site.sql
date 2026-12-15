-- Forward migration from the original email signup. Existing receipts are
-- evidence only for the privacy notice the user actually accepted.
ALTER TABLE alpha_registration.consents DROP CONSTRAINT consents_version_check,
  ADD COLUMN terms_version text,
  ADD CONSTRAINT signed_versions CHECK(
    (version='alpha-privacy-v1' AND terms_version IS NULL)
    OR (version='alpha-privacy-v2' AND terms_version IS NOT DISTINCT FROM 'alpha-terms-v1'));
ALTER TABLE alpha_registration.codes
  ADD COLUMN expires_in integer NOT NULL DEFAULT 600 CHECK(expires_in BETWEEN 60 AND 600),
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 5);
ALTER TABLE alpha_registration.settings
  ADD COLUMN cooldown_seconds integer NOT NULL DEFAULT 60 CHECK(cooldown_seconds BETWEEN 30 AND 600),
  ADD COLUMN expires_in integer NOT NULL DEFAULT 600 CHECK(expires_in BETWEEN 60 AND 600),
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 5),
  ADD COLUMN verify_ip integer NOT NULL DEFAULT 30 CHECK(verify_ip BETWEEN 1 AND 300),
  ADD COLUMN verify_total integer NOT NULL DEFAULT 1000 CHECK(verify_total BETWEEN 1 AND 10000),
  ADD COLUMN cloud_month integer NOT NULL DEFAULT 400 CHECK(cloud_month BETWEEN 0 AND 400),
  ADD COLUMN asr_month integer NOT NULL DEFAULT 160 CHECK(asr_month BETWEEN 0 AND 160),
  ADD COLUMN ai_month integer NOT NULL DEFAULT 105 CHECK(ai_month BETWEEN 0 AND 105),
  ADD COLUMN asr_minutes integer NOT NULL DEFAULT 0 CHECK(asr_minutes BETWEEN 0 AND 1440),
  ADD COLUMN ai_requests integer NOT NULL DEFAULT 0 CHECK(ai_requests BETWEEN 0 AND 100000),
  ADD COLUMN asr_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN ai_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN help_content jsonb CHECK(jsonb_typeof(help_content)='object' AND octet_length(help_content::text)<=50000),
  ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0);

CREATE TABLE alpha_registration.revisions (
  revision bigint PRIMARY KEY, operation uuid NOT NULL UNIQUE, actor uuid NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(), section text NOT NULL,
  changes jsonb NOT NULL
);
ALTER TABLE alpha_registration.revisions OWNER TO classroom_alpha_signup_writer;
REVOKE ALL ON alpha_registration.revisions FROM PUBLIC, classroom_text_gateway;
GRANT USAGE ON SCHEMA alpha_registration TO classroom_web_session_writer;

-- No direct access for the gateway. Only alpha_cloud.access can reach this
-- through its existing session writer, after the admin and MFA checks.
CREATE FUNCTION alpha_registration.manage(p jsonb, actor uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $manage$
DECLARE
  cfg alpha_registration.settings%ROWTYPE;
  edits jsonb := p->'values';
  section text := p->>'section';
  item jsonb;
  category text;
  result jsonb;
BEGIN
  IF session_user<>'classroom_text_gateway' THEN RETURN '{"error":"FORBIDDEN"}'; END IF;
  IF p->>'action'='guard' THEN
    SELECT jsonb_build_object('cloud_month',cloud_month,'asr_month',asr_month,'ai_month',ai_month,
      'asr_enabled',asr_enabled,'ai_enabled',ai_enabled,'ai_requests',ai_requests,'asr_minutes',asr_minutes)
      INTO STRICT result FROM alpha_registration.settings WHERE singleton FOR SHARE;
    RETURN result;
  END IF;
  IF actor IS NULL OR (p->>'action') NOT IN ('settings','publish') THEN RETURN '{"error":"FORBIDDEN"}'; END IF;
  IF p->>'action'='publish' THEN
    SELECT * INTO STRICT cfg FROM alpha_registration.settings WHERE singleton FOR UPDATE;
    IF cfg.revision IS DISTINCT FROM (p->>'revision')::bigint THEN RETURN '{"error":"REVISION_CONFLICT"}'; END IF;
    IF EXISTS (SELECT FROM alpha_registration.revisions WHERE operation=(p->>'op')::uuid) THEN
      RETURN '{"error":"IDEMPOTENCY_MISMATCH"}';
    END IF;
    IF jsonb_typeof(edits) IS DISTINCT FROM 'object' THEN RETURN '{"error":"VALIDATION_FAILED"}'; END IF;
    IF section='mail' THEN
      UPDATE alpha_registration.settings SET
        enabled=(edits->>'enabled')::boolean, email_day=(edits->>'email_day')::integer,
        ip_hour=(edits->>'ip_hour')::integer, site_day=(edits->>'site_day')::integer,
        site_total=(edits->>'site_total')::bigint, cooldown_seconds=(edits->>'cooldown_seconds')::integer,
        expires_in=(edits->>'expires_in')::integer, max_attempts=(edits->>'max_attempts')::integer,
        verify_ip=(edits->>'verify_ip')::integer, verify_total=(edits->>'verify_total')::integer
        WHERE singleton;
      IF NOT (edits->>'enabled')::boolean THEN
        UPDATE alpha_registration.codes SET state='closed' WHERE state<>'closed';
      END IF;
    ELSIF section='cloud' THEN
      UPDATE alpha_registration.settings SET
        cloud_month=(edits->>'cloud_month')::integer, asr_month=(edits->>'asr_month')::integer,
        ai_month=(edits->>'ai_month')::integer, asr_minutes=(edits->>'asr_minutes')::integer,
        ai_requests=(edits->>'ai_requests')::integer, asr_enabled=(edits->>'asr_enabled')::boolean,
        ai_enabled=(edits->>'ai_enabled')::boolean WHERE singleton;
    ELSIF section='help' THEN
      IF edits - 'guide' - 'faq' <> '{}'::jsonb THEN RETURN '{"error":"VALIDATION_FAILED"}'; END IF;
      FOREACH category IN ARRAY ARRAY['guide','faq'] LOOP
        IF jsonb_typeof(edits->category) IS DISTINCT FROM 'array'
           OR jsonb_array_length(edits->category) NOT BETWEEN 1 AND 16 THEN RETURN '{"error":"VALIDATION_FAILED"}'; END IF;
        FOR item IN SELECT jsonb_array_elements(edits->category) LOOP
          IF jsonb_typeof(item->'title') IS DISTINCT FROM 'string' OR jsonb_typeof(item->'body') IS DISTINCT FROM 'string'
             OR item - 'title' - 'body' <> '{}'::jsonb OR length(trim(item->>'title')) NOT BETWEEN 1 AND 60
             OR length(trim(item->>'body')) NOT BETWEEN 1 AND 1500 THEN RETURN '{"error":"VALIDATION_FAILED"}'; END IF;
        END LOOP;
      END LOOP;
      UPDATE alpha_registration.settings SET help_content=edits WHERE singleton;
    ELSE RETURN '{"error":"VALIDATION_FAILED"}';
    END IF;
    UPDATE alpha_registration.settings SET revision=revision+1 WHERE singleton;
    INSERT INTO alpha_registration.revisions(revision,operation,actor,section,changes)
      VALUES(cfg.revision+1,(p->>'op')::uuid,actor,section,edits);
  END IF;
  SELECT (to_jsonb(t)-'singleton') || jsonb_build_object('sent_day',
    (SELECT count(*) FROM alpha_registration.codes WHERE issued_at>clock_timestamp()-interval '24 hours'),
    'recent',(SELECT coalesce(jsonb_agg(row_to_json(h) ORDER BY revision DESC),'[]'::jsonb)
      FROM (SELECT r.revision,r.section,r.saved_at FROM alpha_registration.revisions r ORDER BY r.revision DESC LIMIT 5) h))
    INTO STRICT result FROM alpha_registration.settings t WHERE singleton;
  RETURN result;
END $manage$;
ALTER FUNCTION alpha_registration.manage(jsonb,uuid) OWNER TO classroom_alpha_signup_writer;
REVOKE ALL ON FUNCTION alpha_registration.manage(jsonb,uuid) FROM PUBLIC, classroom_text_gateway;
GRANT EXECUTE ON FUNCTION alpha_registration.manage(jsonb,uuid) TO classroom_web_session_writer;

CREATE OR REPLACE FUNCTION alpha_registration.access(p jsonb) RETURNS jsonb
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
    RETURN (SELECT jsonb_build_object('enabled',enabled AND sent_total<site_total
        AND (SELECT count(*) FROM alpha_registration.codes
             WHERE issued_at>statement_timestamp()-interval '24 hours')<site_day,
        'verification_allowed',enabled,'cooldown_seconds',cooldown_seconds,'expires_in',expires_in)
      FROM alpha_registration.settings WHERE singleton);
  ELSIF action='help' THEN
    RETURN (SELECT jsonb_build_object('content',help_content) FROM alpha_registration.settings WHERE singleton);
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
        OR (email_key=recipient AND issued_at>moment-make_interval(secs=>cfg.cooldown_seconds)))
      OR (SELECT count(*) FROM alpha_registration.codes WHERE email_key=recipient)>=cfg.email_day
      OR (SELECT count(*) FROM alpha_registration.codes
            WHERE ip_key=source_key AND issued_at>moment-interval '1 hour')>=cfg.ip_hour
      OR (SELECT count(*) FROM alpha_registration.codes)>=cfg.site_day THEN RETURN limited; END IF;
    IF EXISTS (SELECT FROM alpha_registration.codes WHERE email_key=recipient AND proof=p->>'proof') THEN
      RETURN '{"error":"COLLISION"}'::jsonb;
    END IF;
    UPDATE alpha_registration.codes SET state='closed' WHERE email_key=recipient AND state<>'closed';
    INSERT INTO alpha_registration.codes(operation,email_key,ip_key,proof,gate,issued_at,state,expires_in,max_attempts)
      VALUES(operation_id,recipient,source_key,p->>'proof',p->>'gate',moment,'pending',cfg.expires_in,cfg.max_attempts);
    -- Charge before contacting mail transport. Timeouts and expired codes
    -- must not release a slot from the independent lifetime allowance.
    UPDATE alpha_registration.settings SET sent_total=sent_total+1 WHERE singleton;
    RETURN jsonb_build_object('cooldown_seconds',cfg.cooldown_seconds,'expires_in',cfg.expires_in);
  ELSIF action='delivered' THEN
    UPDATE alpha_registration.codes SET state='sent'
      WHERE operation=operation_id AND email_key=recipient AND ip_key=source_key AND state='pending' AND gate=p->>'gate'
        AND issued_at<=moment AND issued_at>moment-make_interval(secs=>expires_in);
    IF NOT FOUND THEN RETURN unavailable; END IF;
    RETURN '{}'::jsonb;
  ELSIF action='verify' THEN
    DELETE FROM alpha_registration.attempts WHERE attempted_at <= moment - interval '10 minutes';
    IF (SELECT count(*) FROM alpha_registration.attempts WHERE ip_key=source_key)>=cfg.verify_ip
       OR (SELECT count(*) FROM alpha_registration.attempts)>=cfg.verify_total THEN RETURN limited; END IF;
    INSERT INTO alpha_registration.attempts VALUES(operation_id,source_key,p->>'request_key',moment)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN refusal; END IF;
  ELSIF action IS DISTINCT FROM 'activate' OR NOT EXISTS (
    SELECT FROM alpha_registration.attempts WHERE operation=operation_id AND ip_key=source_key
      AND request_key=p->>'request_key' AND attempted_at>moment-interval '10 minutes'
  ) THEN RETURN refusal; END IF;

  SELECT * INTO challenge FROM alpha_registration.codes WHERE email_key=recipient AND state='sent' AND gate=p->>'gate'
    AND issued_at<=moment AND issued_at>moment-make_interval(secs=>expires_in) AND attempts<max_attempts FOR UPDATE;
  IF NOT FOUND THEN RETURN refusal; END IF;
  IF challenge.proof IS DISTINCT FROM p->>'proof' THEN
    IF action='verify' THEN
      UPDATE alpha_registration.codes SET attempts=attempts+1,
        state=CASE WHEN attempts+1>=max_attempts THEN 'closed' ELSE state END WHERE operation=challenge.operation;
    END IF;
    RETURN refusal;
  END IF;
  IF action='verify' THEN RETURN jsonb_build_object('challenge',challenge.operation); END IF;
  IF challenge.operation IS DISTINCT FROM (p->>'challenge')::uuid
      OR p->>'privacy_version' IS DISTINCT FROM 'alpha-privacy-v2'
      OR p->>'terms_version' IS DISTINCT FROM 'alpha-terms-v1'
      OR p->'terms_accepted' IS DISTINCT FROM 'true'::jsonb
      OR p->'privacy_accepted' IS DISTINCT FROM 'true'::jsonb
      OR coalesce(p->>'phc','') !~ '^\$argon2id\$v=19\$m=65536,t=3,p=1\$[a-zA-Z0-9+/]{22}\$[a-zA-Z0-9+/]{43}$'
      OR coalesce(p->>'email','') !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN RETURN refusal; END IF;
  PERFORM id FROM public.identity_capacity WHERE id=1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing identity capacity'; END IF;
  moment:=clock_timestamp();
  IF challenge.issued_at>moment OR challenge.issued_at<=moment-make_interval(secs=>challenge.expires_in) THEN RETURN refusal; END IF;
  UPDATE alpha_registration.codes SET state='closed' WHERE operation=challenge.operation;
  uid:=gen_random_uuid();
  INSERT INTO public.users(id,created_at,updated_at,normalized_email,password_hash,role,state,email_verified_at)
    VALUES(uid,moment,moment,p->>'email',p->>'phc','student','active',moment)
    ON CONFLICT DO NOTHING;
  -- An already registered mailbox receives the same reply, without any edit,
  -- password replacement, account recovery, privilege change or session grant.
  IF FOUND THEN
    INSERT INTO identity_control.beta_issuance(user_id,issued_at,changed_at) VALUES(uid,moment,moment);
    INSERT INTO alpha_registration.consents(owner_id,accepted_at,version,terms_version)
      VALUES(uid,moment,p->>'privacy_version',p->>'terms_version');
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
COMMENT ON FUNCTION alpha_registration.access(jsonb) IS 'classroom-alpha-registration-2';
REVOKE ALL ON FUNCTION alpha_registration.access(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION alpha_registration.access(jsonb) TO classroom_text_gateway;
