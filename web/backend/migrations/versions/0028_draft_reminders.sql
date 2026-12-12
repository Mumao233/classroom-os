-- An empty report can predate offline edits. Retain the advisory count, but
-- only explicit resolution ends reminders for an otherwise eligible draft.
-- Replace in place to preserve the worker function owners and execution grants.
CREATE OR REPLACE FUNCTION public.int7b_cache_work(uid uuid, instant timestamptz, batch integer)
RETURNS TABLE(key_id uuid, source_device uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT k.id,k.device_id FROM public.cache_keys k
    JOIN public.devices d ON (d.owner_id,d.id)=(k.owner_id,k.device_id)
    WHERE k.owner_id=uid AND k.destroyed_at IS NULL AND (
        (k.superseded_at IS NULL AND EXISTS (
            SELECT FROM public.auth_sessions s WHERE (s.owner_id,s.device_id)=(uid,k.device_id))
         AND NOT EXISTS (SELECT FROM public.auth_sessions s WHERE (s.owner_id,s.device_id)=(uid,k.device_id)
            AND least(s.revoked_at,s.idle_deadline,s.absolute_deadline,d.revoked_at)>instant))
        OR (k.purpose='recording' AND k.destroy_at IS NULL AND EXISTS (
            SELECT FROM public.capture_leases l WHERE (l.owner_id,l.capture_epoch_id)=(k.owner_id,k.capture_epoch_id)
              AND least(l.expires_at,l.released_at)<=instant))
        OR (k.destroy_at IS NOT NULL AND (k.purpose='learning' OR k.destroy_at<=instant
            OR (k.resolved_at IS NULL AND k.revoked_at IS NULL
                AND (k.purpose='draft' OR k.reported_pending IS DISTINCT FROM 0)
                AND public.int7b_cache_reminder(k.purpose,k.superseded_at,k.destroy_at,instant)>coalesce(k.last_reminder_day,-1)))))
    ORDER BY k.destroy_at NULLS FIRST,k.id LIMIT batch
$$;

CREATE OR REPLACE FUNCTION public.classroom_web_sweep_cache_keys(batch integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE uid uuid; candidate record; k public.cache_keys%ROWTYPE; instant timestamptz;
        point integer; notice_day date; processed integer:=0;
BEGIN
    IF batch IS NULL OR batch NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid sweep batch'; END IF;
    IF NOT public.classroom_web_cache_history_enabled() THEN RETURN public.classroom_web_expire_recordings(batch); END IF;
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
        IF k.destroy_at IS NULL THEN CONTINUE; END IF;
        processed:=processed+1;
        IF k.destroyed_at IS NOT NULL THEN CONTINUE; END IF;
        IF k.purpose='learning' OR instant>=k.destroy_at THEN
            UPDATE public.cache_keys SET wrapped_dek=NULL,destroyed_at=instant WHERE id=k.id;
            IF k.purpose<>'learning' AND k.resolved_at IS NULL
                AND (k.purpose='draft' OR k.reported_pending IS DISTINCT FROM 0) THEN
                PERFORM public.int7b_cache_notice(uid,k.id,180);
            END IF;
        ELSIF k.resolved_at IS NULL AND k.revoked_at IS NULL
            AND (k.purpose='draft' OR k.reported_pending IS DISTINCT FROM 0) THEN
            point:=public.int7b_cache_reminder(k.purpose,k.superseded_at,k.destroy_at,instant);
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

-- The existing digest owner must distinguish draft from recording without
-- obtaining access to the envelope, device, classroom or capture epoch.
DO $roles$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='classroom_web_cache_mail_writer' AND
        (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
     OR EXISTS (SELECT FROM pg_roles r JOIN pg_auth_members m ON r.oid IN (m.roleid,m.member)
        WHERE r.rolname='classroom_web_cache_mail_writer') THEN
    RAISE EXCEPTION 'cache digest owner must be an isolated NOLOGIN role';
  END IF;
END
$roles$;
GRANT SELECT(purpose) ON public.cache_keys TO classroom_web_cache_mail_writer;

CREATE OR REPLACE FUNCTION identity_control.int7b_digest_body(uid uuid, day date) RETURNS jsonb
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
        AND k.last_reminder_day>=30 AND (k.purpose='draft' OR k.reported_pending IS DISTINCT FROM 0)
        AND k.revoked_at IS NULL AND k.resolved_at IS NULL AND k.destroyed_at IS NULL AND k.destroy_at>clock_timestamp()
    GROUP BY u.normalized_email
$$;
