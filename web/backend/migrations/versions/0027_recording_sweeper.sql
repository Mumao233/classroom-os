-- 0026's worker owns both the reminder stream and destruction. Preserve the
-- original dedupe/digest points (0: next login, 179: one day left, 180: gone).
CREATE FUNCTION public.int7b_cache_reminder(purpose text,superseded timestamptz,deadline timestamptz,instant timestamptz)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT CASE WHEN purpose<>'recording' THEN public.int7b_reminder_point(superseded,instant)
        WHEN deadline<=instant+interval '24 hours' THEN 179 WHEN superseded IS NOT NULL THEN 0 END
$$;
REVOKE ALL ON FUNCTION public.int7b_cache_reminder(text,timestamptz,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.int7b_cache_reminder(text,timestamptz,timestamptz,timestamptz)
    TO classroom_web_cache_destroyer;

-- Closing either policy must never turn seven days into indefinite storage.
-- This restricted path cannot affect any draft or learning envelope.
GRANT CREATE ON SCHEMA public TO classroom_web_cache_destroyer;
CREATE FUNCTION public.classroom_web_expire_recordings(batch integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE processed integer;
BEGIN
    IF batch IS NULL OR batch NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid sweep batch'; END IF;
    WITH due AS (
        SELECT k.id,coalesce(k.destroy_at,least(l.expires_at,l.released_at)+interval '168 hours') AS deadline
          FROM public.cache_keys k LEFT JOIN public.capture_leases l
            ON (l.owner_id,l.capture_epoch_id)=(k.owner_id,k.capture_epoch_id)
          WHERE k.purpose='recording' AND k.destroyed_at IS NULL
            AND coalesce(k.destroy_at,least(l.expires_at,l.released_at)+interval '168 hours')<=statement_timestamp()
          ORDER BY deadline,k.id LIMIT batch FOR UPDATE OF k SKIP LOCKED
    )
    UPDATE public.cache_keys k SET wrapped_dek=NULL,destroyed_at=clock_timestamp(),destroy_at=due.deadline
      FROM due WHERE k.id=due.id;
    GET DIAGNOSTICS processed = ROW_COUNT;
    RETURN processed;
END $$;
ALTER FUNCTION public.classroom_web_expire_recordings(integer) OWNER TO classroom_web_cache_destroyer;
REVOKE CREATE ON SCHEMA public FROM classroom_web_cache_destroyer;
REVOKE ALL ON FUNCTION public.classroom_web_expire_recordings(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_expire_recordings(integer) TO classroom_web_deletion_worker;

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
            OR (k.resolved_at IS NULL AND k.revoked_at IS NULL AND k.reported_pending IS DISTINCT FROM 0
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
            IF k.purpose<>'learning' AND k.resolved_at IS NULL AND k.reported_pending IS DISTINCT FROM 0 THEN
                PERFORM public.int7b_cache_notice(uid,k.id,180);
            END IF;
        ELSIF k.resolved_at IS NULL AND k.revoked_at IS NULL AND k.reported_pending IS DISTINCT FROM 0 THEN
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
