-- Private, fixed-purpose worker entrypoints. Neither login has table access.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='classroom_web_cache_mail_writer') THEN
    CREATE ROLE classroom_web_cache_mail_writer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
        NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname IN
        ('classroom_web_cache_mail_writer','classroom_web_notification_writer') AND
        (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
     OR EXISTS (SELECT FROM pg_roles r JOIN pg_auth_members m ON r.oid IN (m.roleid,m.member)
        WHERE r.rolname IN ('classroom_web_cache_mail_writer','classroom_web_notification_writer')) THEN
    RAISE EXCEPTION 'cache worker function owners must be isolated NOLOGIN roles';
  END IF;
END
$roles$;

CREATE TABLE identity_control.cache_recovery_mail (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES public.users(id),
    sweep_day date NOT NULL,
    state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','sending','sent','discarded')),
    encrypted_payload bytea CHECK (octet_length(encrypted_payload) BETWEEN 28 AND 2048),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    lease_id uuid,
    lease_until timestamptz,
    UNIQUE (owner_id,sweep_day),
    CHECK ((state='sending')=(lease_id IS NOT NULL) AND (state='sending')=(lease_until IS NOT NULL)),
    CHECK (state='sending' OR encrypted_payload IS NULL)
);
ALTER TABLE identity_control.cache_recovery_mail OWNER TO classroom_web_identity_table_owner;
ALTER TABLE identity_control.cache_recovery_mail ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_control.cache_recovery_mail FORCE ROW LEVEL SECURITY;
REVOKE ALL ON identity_control.cache_recovery_mail FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_control TO classroom_web_cache_destroyer,classroom_web_cache_mail_writer;
GRANT USAGE ON SCHEMA public,identity_api TO classroom_web_cache_mail_writer;
GRANT INSERT(owner_id,sweep_day),SELECT(owner_id,sweep_day) ON identity_control.cache_recovery_mail
    TO classroom_web_cache_destroyer;
CREATE POLICY cache_mail_enqueue ON identity_control.cache_recovery_mail TO classroom_web_cache_destroyer
    USING(true) WITH CHECK(true);
GRANT SELECT,UPDATE(state,encrypted_payload,attempts,lease_id,lease_until) ON identity_control.cache_recovery_mail
    TO classroom_web_cache_mail_writer;
CREATE POLICY cache_mail_dispatch ON identity_control.cache_recovery_mail TO classroom_web_cache_mail_writer
    USING(true) WITH CHECK(true);
GRANT SELECT(id,state,deleted_at,normalized_email) ON public.users TO classroom_web_cache_mail_writer;
CREATE POLICY cache_digest_recipient ON public.users FOR SELECT TO classroom_web_cache_mail_writer USING(true);
GRANT SELECT(owner_id,id,resolved_at,revoked_at,destroyed_at,destroy_at,reported_pending,last_reminder_day)
    ON public.cache_keys TO classroom_web_cache_mail_writer;
CREATE POLICY cache_digest_deadlines ON public.cache_keys FOR SELECT TO classroom_web_cache_mail_writer USING(true);
GRANT SELECT(owner_id,object_id,message_code,created_at,resolved_at)
    ON public.notifications TO classroom_web_cache_mail_writer;
CREATE POLICY cache_digest_notices ON public.notifications FOR SELECT TO classroom_web_cache_mail_writer
    USING(message_code='CACHE_KEY_RECOVERY_DUE');
GRANT SELECT(owner_id,object_id,message_code,resolved_at,created_at) ON public.notifications TO classroom_web_notification_writer;

CREATE INDEX cache_lifecycle_candidates ON public.cache_keys(owner_id,device_id,id)
    WHERE destroyed_at IS NULL;
CREATE INDEX cache_digest_notices_due ON public.notifications(owner_id,created_at,object_id)
    WHERE message_code='CACHE_KEY_RECOVERY_DUE' AND resolved_at IS NULL;
CREATE INDEX cache_digest_dispatch ON identity_control.cache_recovery_mail(sweep_day,id)
    WHERE state IN ('waiting','sending');

-- Exact elapsed durations, independent of the database's time zone and DST.
CREATE FUNCTION public.int7b_reminder_point(origin timestamptz, instant timestamptz)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
    SELECT max(d) FROM unnest(ARRAY[0,30,60,90,120,150,173,179]) d
    WHERE origin + d * interval '24 hours' <= instant
$$;
REVOKE ALL ON FUNCTION public.int7b_reminder_point(timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.int7b_reminder_point(timestamptz,timestamptz) TO classroom_web_cache_destroyer;

-- This read selects candidates only. mark_cache_device serializes with session
-- touch/rotation and determines the exact end from the locked session history.
CREATE FUNCTION public.int7b_cache_work(uid uuid, instant timestamptz, batch integer)
RETURNS TABLE(key_id uuid, source_device uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT k.id,k.device_id FROM public.cache_keys k
    JOIN public.devices d ON (d.owner_id,d.id)=(k.owner_id,k.device_id)
    WHERE k.owner_id=uid AND k.destroyed_at IS NULL AND (
        (k.superseded_at IS NULL AND EXISTS (
            SELECT FROM public.auth_sessions s WHERE (s.owner_id,s.device_id)=(uid,k.device_id))
         AND NOT EXISTS (SELECT FROM public.auth_sessions s WHERE (s.owner_id,s.device_id)=(uid,k.device_id)
            AND least(s.revoked_at,s.idle_deadline,s.absolute_deadline,d.revoked_at)>instant))
        OR (k.superseded_at IS NOT NULL AND (k.purpose='learning' OR k.destroy_at<=instant
            OR (k.resolved_at IS NULL AND k.revoked_at IS NULL AND k.reported_pending IS DISTINCT FROM 0
                AND public.int7b_reminder_point(k.superseded_at,instant)>coalesce(k.last_reminder_day,-1)))))
    ORDER BY k.destroy_at NULLS FIRST,k.id LIMIT batch
$$;
GRANT CREATE ON SCHEMA public TO classroom_web_cache_destroyer,classroom_web_notification_writer;
ALTER FUNCTION public.int7b_cache_work(uuid,timestamptz,integer) OWNER TO classroom_web_cache_destroyer;
REVOKE ALL ON FUNCTION public.int7b_cache_work(uuid,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.int7b_cache_work(uuid,timestamptz,integer)
    TO classroom_web_cache_mail_writer;

-- Reuse the existing notification writer so the notification and its sequenced
-- notification.created event commit only once, in the same transaction.
CREATE FUNCTION public.int7b_cache_notice(uid uuid, kid uuid, point integer)
RETURNS date LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE code text; dedupe text:='cache-key:'||kid||':'||point;
BEGIN
    code:=CASE WHEN point=180 THEN 'CACHE_KEY_DESTROYED' ELSE 'CACHE_KEY_RECOVERY_DUE' END;
    PERFORM public.classroom_web_create_notification(uid,kid,NULL,NULL,'security','warning',code,dedupe);
    -- Use the emitted notice's date when a batch crosses UTC midnight.
    RETURN (SELECT (created_at AT TIME ZONE 'UTC')::date FROM public.notifications
            WHERE owner_id=uid AND dedupe_key=dedupe);
END $$;
ALTER FUNCTION public.int7b_cache_notice(uuid,uuid,integer) OWNER TO classroom_web_notification_writer;
REVOKE ALL ON FUNCTION public.int7b_cache_notice(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.int7b_cache_notice(uuid,uuid,integer) TO classroom_web_cache_destroyer;

CREATE FUNCTION public.int7b_resolve_notices() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    UPDATE public.notifications SET resolved_at=clock_timestamp()
    WHERE owner_id=NEW.owner_id AND object_id=NEW.id AND message_code='CACHE_KEY_RECOVERY_DUE' AND resolved_at IS NULL;
    RETURN NULL;
END $$;
ALTER FUNCTION public.int7b_resolve_notices() OWNER TO classroom_web_notification_writer;
REVOKE ALL ON FUNCTION public.int7b_resolve_notices() FROM PUBLIC;
CREATE TRIGGER int7b_resolve_cache_notices AFTER UPDATE ON public.cache_keys FOR EACH ROW
    WHEN (OLD.resolved_at IS DISTINCT FROM NEW.resolved_at OR OLD.destroyed_at IS DISTINCT FROM NEW.destroyed_at
        OR (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL))
    EXECUTE FUNCTION public.int7b_resolve_notices();

CREATE FUNCTION public.classroom_web_sweep_cache_keys(batch integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE uid uuid; candidate record; k public.cache_keys%ROWTYPE; instant timestamptz;
        point integer; notice_day date; processed integer:=0;
BEGIN
    IF batch IS NULL OR batch NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid sweep batch'; END IF;
    IF NOT public.classroom_web_cache_history_enabled() THEN RETURN 0; END IF;
    -- An account lock precedes device/session/key locks everywhere. SKIP LOCKED
    -- lets another worker process a different owner without duplicating a batch.
    SELECT u.id INTO uid FROM public.users u WHERE u.state IN ('active','disabled') AND u.deleted_at IS NULL
        AND EXISTS(SELECT FROM public.int7b_cache_work(u.id,statement_timestamp(),1))
        ORDER BY u.id LIMIT 1 FOR UPDATE OF u SKIP LOCKED;
    IF uid IS NULL THEN RETURN 0; END IF;
    FOR candidate IN SELECT * FROM public.int7b_cache_work(uid,clock_timestamp(),batch) LOOP
        PERFORM public.classroom_web_mark_cache_device(uid,candidate.source_device,candidate.key_id);
        SELECT * INTO k FROM public.cache_keys WHERE owner_id=uid AND id=candidate.key_id FOR UPDATE;
        instant:=clock_timestamp();
        IF k.superseded_at IS NULL THEN CONTINUE; END IF;
        processed:=processed+1;
        IF k.destroyed_at IS NOT NULL THEN CONTINUE; END IF;
        IF k.purpose='learning' OR instant>=k.destroy_at THEN
            UPDATE public.cache_keys SET wrapped_dek=NULL,destroyed_at=instant WHERE id=k.id;
            IF k.purpose<>'learning' AND k.resolved_at IS NULL AND k.reported_pending IS DISTINCT FROM 0 THEN
                PERFORM public.int7b_cache_notice(uid,k.id,180);
            END IF;
        ELSIF k.resolved_at IS NULL AND k.revoked_at IS NULL AND k.reported_pending IS DISTINCT FROM 0 THEN
            point:=public.int7b_reminder_point(k.superseded_at,instant);
            IF point>coalesce(k.last_reminder_day,-1) THEN
                UPDATE public.cache_keys SET last_reminder_day=point WHERE id=k.id;
                notice_day:=public.int7b_cache_notice(uid,k.id,point);
                IF point>=30 THEN
                    INSERT INTO identity_control.cache_recovery_mail(owner_id,sweep_day)
                    SELECT uid,notice_day WHERE NOT EXISTS (
                        SELECT FROM identity_control.cache_recovery_mail m WHERE m.owner_id=uid AND m.sweep_day=notice_day)
                    ON CONFLICT (owner_id,sweep_day) DO NOTHING;
                END IF;
            END IF;
        END IF;
    END LOOP;
    RETURN processed;
END $$;
ALTER FUNCTION public.classroom_web_sweep_cache_keys(integer) OWNER TO classroom_web_cache_destroyer;
REVOKE ALL ON FUNCTION public.classroom_web_sweep_cache_keys(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_sweep_cache_keys(integer) TO classroom_web_deletion_worker;
REVOKE CREATE ON SCHEMA public FROM classroom_web_cache_destroyer,classroom_web_notification_writer;

-- One account/day intent survives a crash between the sweep and encryption.
-- The spool holds no recipient or content in cleartext. Its dispatcher has
-- only these four explicitly provisioned functions, and no table grants.
GRANT EXECUTE ON FUNCTION public.classroom_web_cache_history_enabled() TO classroom_web_cache_mail_writer;
GRANT CREATE ON SCHEMA identity_control,identity_api TO classroom_web_cache_mail_writer;

CREATE FUNCTION identity_control.int7b_digest_body(uid uuid, day date) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path=pg_catalog AS $$
    SELECT jsonb_build_object('email',u.normalized_email,'count',count(DISTINCT k.id),
        'earliest_deadline',to_char(min(k.destroy_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
    FROM public.users u
    JOIN public.notifications n ON n.owner_id=u.id
    JOIN public.cache_keys k ON (k.owner_id,k.id)=(n.owner_id,n.object_id)
    WHERE u.id=uid AND u.state='active' AND u.deleted_at IS NULL AND u.normalized_email LIKE '%.test'
        AND day=(clock_timestamp() AT TIME ZONE 'UTC')::date
        AND n.message_code='CACHE_KEY_RECOVERY_DUE' AND n.resolved_at IS NULL
        AND n.created_at >= (day::timestamp AT TIME ZONE 'UTC')
        AND n.created_at < ((day+1)::timestamp AT TIME ZONE 'UTC')
        AND k.last_reminder_day>=30 AND k.reported_pending IS DISTINCT FROM 0
        AND k.revoked_at IS NULL AND k.resolved_at IS NULL AND k.destroyed_at IS NULL AND k.destroy_at>clock_timestamp()
    GROUP BY u.normalized_email
$$;
ALTER FUNCTION identity_control.int7b_digest_body(uuid,date) OWNER TO classroom_web_cache_mail_writer;
REVOKE ALL ON FUNCTION identity_control.int7b_digest_body(uuid,date) FROM PUBLIC;

CREATE FUNCTION identity_api.claim_cache_digest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j identity_control.cache_recovery_mail%ROWTYPE; body jsonb; claim uuid:=gen_random_uuid();
BEGIN
    IF NOT public.classroom_web_cache_history_enabled() THEN RETURN NULL; END IF;
    SELECT * INTO j FROM identity_control.cache_recovery_mail m
    WHERE (m.state='waiting' OR (m.state='sending' AND m.lease_until<=clock_timestamp()))
        -- Wait for the final batch before calculating the day's digest.
        AND (m.sweep_day<(clock_timestamp() AT TIME ZONE 'UTC')::date OR NOT EXISTS (
            SELECT FROM public.int7b_cache_work(m.owner_id,statement_timestamp(),1)))
    ORDER BY m.sweep_day,m.id LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    body:=identity_control.int7b_digest_body(j.owner_id,j.sweep_day);
    IF body IS NULL OR j.attempts>=3 THEN
        UPDATE identity_control.cache_recovery_mail SET state='discarded',lease_id=NULL,lease_until=NULL,
            encrypted_payload=NULL WHERE id=j.id;
        RETURN jsonb_build_object('discarded',true);
    END IF;
    UPDATE identity_control.cache_recovery_mail SET state='sending',lease_id=claim,
        lease_until=clock_timestamp()+interval '30 seconds',attempts=attempts+1,encrypted_payload=NULL
        WHERE id=j.id;
    RETURN jsonb_build_object('id',j.id,'lease_id',claim,'body',body);
END $$;

CREATE FUNCTION identity_api.seal_cache_digest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF length(p->>'envelope') NOT BETWEEN 40 AND 2800 THEN RETURN 'false'::jsonb; END IF;
    UPDATE identity_control.cache_recovery_mail SET encrypted_payload=decode(p->>'envelope','base64')
        WHERE id=(p->>'id')::uuid AND lease_id=(p->>'lease_id')::uuid AND state='sending'
            AND lease_until>clock_timestamp() AND encrypted_payload IS NULL;
    RETURN to_jsonb(FOUND);
END $$;

CREATE FUNCTION identity_api.read_cache_digest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j identity_control.cache_recovery_mail%ROWTYPE; body jsonb;
BEGIN
    IF NOT public.classroom_web_cache_history_enabled() THEN RETURN NULL; END IF;
    -- Keep only this spool row locked across the atomic synthetic mailbox
    -- rename and finish. Account erasure discards this row in its transaction;
    -- whichever wins the lock orders delivery before erasure or cancels it.
    SELECT * INTO j FROM identity_control.cache_recovery_mail WHERE id=(p->>'id')::uuid
        AND lease_id=(p->>'lease_id')::uuid AND state='sending' AND lease_until>clock_timestamp() FOR UPDATE;
    IF NOT FOUND OR j.encrypted_payload IS NULL OR j.lease_until<=clock_timestamp() THEN RETURN NULL; END IF;
    body:=identity_control.int7b_digest_body(j.owner_id,j.sweep_day);
    IF body IS NULL THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('body',body,'envelope',replace(encode(j.encrypted_payload,'base64'),chr(10),''));
END $$;

CREATE FUNCTION identity_api.finish_cache_digest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF p->>'result' IS NULL OR p->>'result' NOT IN ('sent','discarded','changed') THEN RETURN 'false'::jsonb; END IF;
    UPDATE identity_control.cache_recovery_mail SET
        state=CASE WHEN p->>'result'='changed' THEN 'waiting' ELSE p->>'result' END,
        attempts=CASE WHEN p->>'result'='changed' THEN 0 ELSE attempts END,
        encrypted_payload=NULL,lease_id=NULL,lease_until=NULL
    WHERE id=(p->>'id')::uuid AND lease_id=(p->>'lease_id')::uuid AND state='sending'
        AND lease_until>clock_timestamp();
    RETURN to_jsonb(FOUND);
END $$;

CREATE FUNCTION identity_control.int7b_cancel_digest() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    UPDATE identity_control.cache_recovery_mail SET state='discarded',lease_id=NULL,lease_until=NULL,
        encrypted_payload=NULL WHERE owner_id=NEW.id AND state IN ('waiting','sending');
    RETURN NULL;
END $$;
ALTER FUNCTION identity_control.int7b_cancel_digest() OWNER TO classroom_web_cache_mail_writer;
REVOKE ALL ON FUNCTION identity_control.int7b_cancel_digest() FROM PUBLIC;
CREATE TRIGGER int7b_cancel_digest AFTER UPDATE OF state,deleted_at ON public.users FOR EACH ROW
    WHEN (NEW.state IN ('erasing','erased') OR NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION identity_control.int7b_cancel_digest();

ALTER FUNCTION identity_api.claim_cache_digest(jsonb) OWNER TO classroom_web_cache_mail_writer;
ALTER FUNCTION identity_api.seal_cache_digest(jsonb) OWNER TO classroom_web_cache_mail_writer;
ALTER FUNCTION identity_api.read_cache_digest(jsonb) OWNER TO classroom_web_cache_mail_writer;
ALTER FUNCTION identity_api.finish_cache_digest(jsonb) OWNER TO classroom_web_cache_mail_writer;
REVOKE ALL ON FUNCTION identity_api.claim_cache_digest(jsonb),identity_api.seal_cache_digest(jsonb),
    identity_api.read_cache_digest(jsonb),identity_api.finish_cache_digest(jsonb) FROM PUBLIC;
REVOKE CREATE ON SCHEMA identity_control,identity_api FROM classroom_web_cache_mail_writer;
