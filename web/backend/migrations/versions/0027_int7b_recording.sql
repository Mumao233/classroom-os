-- INT-7b-3. 0026 ships without a recording issuer. Never silently associate
-- a legacy, unscoped recording envelope with an arbitrary recent epoch.
ALTER TABLE public.capture_epochs
  ADD COLUMN persistent_recovery boolean NOT NULL DEFAULT false,
  ADD UNIQUE(owner_id,device_id,class_session_id,id);
LOCK TABLE public.cache_keys IN ACCESS EXCLUSIVE MODE;
DO $constraints$
DECLARE old_unique name; old_deadline name;
BEGIN
  IF EXISTS (SELECT FROM public.cache_keys WHERE purpose='recording' AND destroyed_at IS NULL) THEN
    RAISE EXCEPTION 'unscoped recording envelope requires explicit reconciliation before upgrade';
  END IF;
  -- Both were unnamed. Match the defining columns/condition, not truncated
  -- names or auto-assigned constraint suffixes.
  SELECT conname INTO STRICT old_unique FROM pg_constraint c
    WHERE c.conrelid='public.cache_keys'::regclass AND c.contype='u'
      AND pg_get_constraintdef(c.oid)='UNIQUE (owner_id, device_id, purpose, class_session_id, key_version)';
  SELECT conname INTO STRICT old_deadline FROM pg_constraint c
    WHERE c.conrelid='public.cache_keys'::regclass AND c.contype='c'
      AND pg_get_expr(c.conbin,c.conrelid) LIKE '%superseded_at IS NULL%destroy_at IS NULL%';
  EXECUTE format('ALTER TABLE public.cache_keys DROP CONSTRAINT %I, DROP CONSTRAINT %I',old_unique,old_deadline);
END $constraints$;

ALTER TABLE public.cache_keys
  ADD COLUMN capture_epoch_id uuid,
  ADD CONSTRAINT cache_keys_recording_scope CHECK (
      (purpose='recording' AND (capture_epoch_id IS NOT NULL OR destroyed_at IS NOT NULL))
      OR (purpose<>'recording' AND capture_epoch_id IS NULL)),
  ADD CONSTRAINT cache_keys_deadline CHECK (
      (superseded_at IS NULL)=(destroy_at IS NULL) OR
      (purpose='recording' AND superseded_at IS NULL)),
  ADD FOREIGN KEY(owner_id,device_id,class_session_id,capture_epoch_id)
      REFERENCES public.capture_epochs(owner_id,device_id,class_session_id,id) ON DELETE RESTRICT,
  ADD UNIQUE(owner_id,device_id,purpose,class_session_id,capture_epoch_id,key_version);
-- The partial index cache_keys_without_classroom continues protecting draft/learning.
CREATE INDEX cache_recording_due ON public.cache_keys(destroy_at,owner_id,capture_epoch_id)
  WHERE purpose='recording' AND destroyed_at IS NULL;
GRANT INSERT(capture_epoch_id) ON public.cache_keys TO classroom_web_runtime;
GRANT SELECT(owner_id,capture_epoch_id,expires_at,released_at) ON public.capture_leases TO classroom_web_cache_destroyer;
CREATE POLICY cache_recording_expiry ON public.capture_leases FOR SELECT TO classroom_web_cache_destroyer USING(true);

CREATE FUNCTION public.classroom_web_bind_recording_key() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
      SELECT FROM public.capture_epochs e JOIN public.capture_leases l
        ON (l.owner_id,l.capture_epoch_id,l.device_id,l.fence_token)=(e.owner_id,e.id,e.device_id,e.fence_token)
      WHERE (e.owner_id,e.device_id,e.class_session_id,e.id)=(NEW.owner_id,NEW.device_id,NEW.class_session_id,NEW.capture_epoch_id)
        AND e.persistent_recovery AND e.status IN ('recording','paused')
        AND l.released_at IS NULL AND l.expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'recording key requires a dedicated live epoch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.classroom_web_bind_recording_key() FROM PUBLIC;
CREATE TRIGGER cache_recording_bind BEFORE INSERT ON public.cache_keys
  FOR EACH ROW WHEN (NEW.purpose='recording') EXECUTE FUNCTION public.classroom_web_bind_recording_key();

-- Stop, resume, takeover and offline sealing all retire an epoch. Deadlines
-- can move earlier (a takeover before the old lease expires), never later.
GRANT CREATE ON SCHEMA public TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer;
CREATE FUNCTION public.classroom_web_end_recording_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.cache_keys
    SET destroy_at=least(destroy_at,NEW.wall_ended_at+interval '168 hours')
    WHERE (owner_id,capture_epoch_id)=(NEW.owner_id,NEW.id) AND purpose='recording' AND destroyed_at IS NULL;
  RETURN NULL;
END $$;
ALTER FUNCTION public.classroom_web_end_recording_key() OWNER TO classroom_web_cache_destroyer;
REVOKE ALL ON FUNCTION public.classroom_web_end_recording_key() FROM PUBLIC;
CREATE TRIGGER cache_recording_end AFTER UPDATE OF wall_ended_at ON public.capture_epochs
  FOR EACH ROW WHEN (NEW.persistent_recovery AND NEW.wall_ended_at IS NOT NULL)
  EXECUTE FUNCTION public.classroom_web_end_recording_key();

-- Reuse the existing per-session release receipt. Old draft releases need no
-- upload authority. Reissuing a key after fresh proof replaces only its window.
ALTER TABLE identity_control.cache_recovery_releases ADD COLUMN expires_at timestamptz;
GRANT UPDATE(expires_at) ON identity_control.cache_recovery_releases TO classroom_web_cache_recovery_writer;
CREATE FUNCTION public.classroom_web_recording_release(uid uuid,sid uuid,epoch uuid) RETURNS timestamptz
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT max(least(r.expires_at,k.destroy_at))
    FROM identity_control.cache_recovery_releases r
    JOIN public.cache_keys k ON (k.owner_id,k.id)=(r.owner_id,r.key_id)
    WHERE uid=nullif(current_setting('app.owner_id',true),'')::uuid
      AND (r.owner_id,r.session_id,k.capture_epoch_id)=(uid,sid,epoch)
      AND k.purpose='recording' AND k.revoked_at IS NULL AND k.destroyed_at IS NULL
      AND k.resolved_at IS NULL AND r.expires_at>clock_timestamp() AND k.destroy_at>clock_timestamp()
$$;
ALTER FUNCTION public.classroom_web_recording_release(uuid,uuid,uuid) OWNER TO classroom_web_cache_recovery_writer;
REVOKE ALL ON FUNCTION public.classroom_web_recording_release(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_recording_release(uuid,uuid,uuid) TO classroom_web_runtime;
REVOKE CREATE ON SCHEMA public FROM classroom_web_cache_destroyer,classroom_web_cache_recovery_writer;

CREATE OR REPLACE FUNCTION public.classroom_web_mark_cache_device(uid uuid,did uuid,only_key uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE epoch bigint; device_revoked timestamptz; ended timestamptz; n timestamptz;
BEGIN
  SELECT security_epoch INTO epoch FROM public.users WHERE id=uid FOR SHARE;
  SELECT revoked_at INTO device_revoked FROM public.devices WHERE (owner_id,id)=(uid,did) FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM id FROM public.auth_sessions WHERE (owner_id,device_id)=(uid,did) ORDER BY id FOR SHARE;
  n:=clock_timestamp();
  -- An expired lease is sufficient even while its browser session lives.
  UPDATE public.cache_keys k SET destroy_at=least(l.expires_at,l.released_at)+interval '168 hours'
    FROM public.capture_leases l
    WHERE (k.owner_id,k.device_id)=(uid,did) AND k.purpose='recording'
      AND (l.owner_id,l.capture_epoch_id)=(k.owner_id,k.capture_epoch_id)
      AND least(l.expires_at,l.released_at)<=n AND k.destroyed_at IS NULL AND k.destroy_at IS NULL
      AND (only_key IS NULL OR k.id=only_key);
  IF device_revoked IS NULL AND EXISTS (SELECT FROM public.auth_sessions
      WHERE (owner_id,device_id)=(uid,did) AND revoked_at IS NULL AND security_epoch=epoch
        AND n<least(idle_deadline,absolute_deadline)) THEN RETURN; END IF;
  -- All supported epoch changes in 0025 revoke derived sessions. New epoch
  -- changes additionally stamp that event even when performed by another writer.
  SELECT max(least(s.revoked_at,s.idle_deadline,s.absolute_deadline,device_revoked)) INTO ended
    FROM public.auth_sessions s WHERE (s.owner_id,s.device_id)=(uid,did);
  -- Keep legacy rows without session history intact. They have no provable
  -- last session end from which the retention clock could be started.
  IF ended IS NULL OR ended>n THEN RETURN; END IF;
  -- Logout can precede natural expiry. A superseded device cannot renew.
  UPDATE public.cache_keys k SET superseded_at=ended,
      destroy_at=CASE WHEN purpose='recording' THEN coalesce(k.destroy_at,(
        SELECT least(l.expires_at,l.released_at)+interval '168 hours' FROM public.capture_leases l
        WHERE (l.owner_id,l.capture_epoch_id)=(k.owner_id,k.capture_epoch_id)))
        ELSE ended+interval '4320 hours' END,
      destroyed_at=CASE WHEN purpose='learning' THEN n ELSE destroyed_at END,
      wrapped_dek=CASE WHEN purpose='learning' THEN NULL ELSE wrapped_dek END
    WHERE (owner_id,device_id)=(uid,did) AND superseded_at IS NULL AND destroyed_at IS NULL
      AND (only_key IS NULL OR id=only_key);
END $$;

CREATE OR REPLACE FUNCTION public.classroom_web_authorize_cache_key(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $f$
DECLARE uid uuid:=(p->>'owner_id')::uuid;did uuid:=(p->>'device_id')::uuid;
    sid uuid:=(p->>'session_id')::uuid;d public.devices%ROWTYPE;r public.reauth_proofs%ROWTYPE;
    policy identity_control.cache_policy%ROWTYPE;n timestamptz;until_at timestamptz;
BEGIN
    IF uid IS DISTINCT FROM nullif(current_setting('app.owner_id',true),'')::uuid THEN RETURN NULL;END IF;
    PERFORM id FROM public.users WHERE id=uid AND state='active' AND deleted_at IS NULL
        AND email_verified_at IS NOT NULL AND security_epoch=(p->>'security_epoch')::bigint AND role=p->>'role' FOR SHARE;
    IF NOT FOUND OR NOT public.classroom_web_session_valid(uid,sid,did,(p->>'security_epoch')::bigint,p->>'role') THEN RETURN NULL;END IF;
    SELECT * INTO policy FROM identity_control.cache_policy WHERE singleton FOR SHARE;
    IF NOT FOUND OR NOT policy.enabled OR (p->>'scope'='recording_recovery' AND NOT policy.history_enabled)
        OR p->>'purpose' IS DISTINCT FROM 'unlockCache'
        THEN RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;
    IF (p->>'scope'='recording_recovery') IS DISTINCT FROM (p->>'capture_epoch_id' IS NOT NULL)
        OR p->>'scope' IS NULL OR p->>'scope' NOT IN ('learning','drafts','recording_recovery')
        THEN RETURN jsonb_build_object('error','FORBIDDEN');END IF;
    SELECT * INTO d FROM public.devices WHERE owner_id=uid AND id=did FOR SHARE;
    IF d.id IS NULL OR d.revoked_at IS NOT NULL OR d.key_epoch IS DISTINCT FROM (p->>'key_epoch')::bigint
        OR (p->>'scope' IN ('learning','drafts') AND NOT d.trusted) THEN RETURN jsonb_build_object('error','FORBIDDEN');END IF;
    SELECT * INTO r FROM public.reauth_proofs WHERE token_hash=p->>'reauth_hash' AND owner_id=uid FOR UPDATE;
    n:=clock_timestamp();
    IF r.id IS NULL OR r.session_id<>sid OR r.device_id<>did OR r.security_epoch<>(p->>'security_epoch')::bigint
        OR r.purpose IS DISTINCT FROM p->>'purpose' OR r.target_id<>did OR r.commitment IS DISTINCT FROM p->>'commitment'
        OR r.operation_key IS DISTINCT FROM (p->>'operation_key')::uuid OR r.consumed_at IS NOT NULL
        OR n>=least(r.expires_at,r.verified_at+make_interval(secs=>policy.reauth_window_seconds))
        THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED');END IF;
    SELECT least(n+make_interval(secs=>policy.unlock_window_seconds),s.idle_deadline,s.absolute_deadline)
        INTO until_at FROM public.auth_sessions s WHERE s.id=sid AND s.owner_id=uid;
    IF until_at IS NULL OR n>=until_at THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED');END IF;
    UPDATE public.reauth_proofs SET consumed_at=n WHERE id=r.id;
    RETURN jsonb_build_object('expires_at',until_at,'policy_revision',policy.policy_revision);
END $f$;

CREATE OR REPLACE FUNCTION public.classroom_web_cache_history_list(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=(p->>'owner_id')::uuid; ctx jsonb; source uuid; items jsonb;
BEGIN
  ctx:=public.classroom_web_cache_history_context(p);
  IF ctx ? 'error' THEN RETURN ctx; END IF;
  -- The unlocked candidate scan is only a hint. The helper takes the same
  -- session locks as a touch/rotation and derives the event time afresh.
  FOR source IN SELECT DISTINCT k.device_id FROM public.cache_keys k
      JOIN public.users u ON u.id=k.owner_id JOIN public.devices d ON (d.owner_id,d.id)=(k.owner_id,k.device_id)
      WHERE k.owner_id=uid AND k.purpose IN ('draft','recording') AND k.destroyed_at IS NULL AND k.superseded_at IS NULL
        AND EXISTS (SELECT FROM public.auth_sessions s WHERE (s.owner_id,s.device_id)=(uid,k.device_id))
        AND (d.revoked_at IS NOT NULL OR NOT EXISTS (SELECT FROM public.auth_sessions s
             WHERE (s.owner_id,s.device_id)=(uid,k.device_id) AND s.revoked_at IS NULL AND s.security_epoch=u.security_epoch
               AND clock_timestamp()<least(s.idle_deadline,s.absolute_deadline))) ORDER BY k.device_id
  LOOP PERFORM public.classroom_web_mark_cache_device(uid,source); END LOOP;
  SELECT coalesce(jsonb_agg(CASE WHEN page.capture_epoch_id IS NULL
        THEN to_jsonb(page)-'capture_epoch_id' ELSE to_jsonb(page) END ORDER BY page.destroy_at,page.key_id),'[]'::jsonb) INTO items FROM (
    SELECT k.id AS key_id,k.device_id AS source_device_id,d.device_name AS source_device_name,
      CASE k.purpose WHEN 'draft' THEN 'drafts' ELSE 'recording_recovery' END AS scope,k.class_session_id,k.capture_epoch_id,k.key_version,k.created_at,
      CASE WHEN d.revoked_at<=k.superseded_at THEN 'device_revoked' ELSE 'session_ended' END AS reason,
      k.superseded_at,k.destroy_at,k.reported_pending,(ctx->>'login_at')::timestamptz<=k.superseded_at AS requires_new_login
      FROM public.cache_keys k JOIN public.devices d ON (d.owner_id,d.id)=(uid,k.device_id)
      WHERE k.owner_id=uid AND k.purpose IN ('draft','recording') AND k.resolved_at IS NULL AND k.destroyed_at IS NULL AND k.revoked_at IS NULL
        AND k.superseded_at IS NOT NULL AND k.destroy_at>clock_timestamp()
        AND (p->>'after_id' IS NULL OR (k.destroy_at,k.id)>((p->>'after_deadline')::timestamptz,(p->>'after_id')::uuid))
      ORDER BY k.destroy_at,k.id LIMIT least(greatest((p->>'limit')::int,1),100)+1
  ) page;
  RETURN jsonb_build_object('items',items);
END $$;

CREATE OR REPLACE FUNCTION public.classroom_web_cache_history_recover(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=(p->>'owner_id')::uuid; source uuid:=(p->>'source_device_id')::uuid; did uuid:=(p->>'device_id')::uuid;
  sid uuid:=(p->>'session_id')::uuid; idem uuid:=(p->>'operation_key')::uuid; k public.cache_keys%ROWTYPE;
  proof public.reauth_proofs%ROWTYPE; ctx jsonb; rec jsonb; n timestamptz; until_at timestamptz;
BEGIN
  ctx:=public.classroom_web_cache_history_context(p);
  IF ctx ? 'error' THEN RETURN ctx; END IF;
  IF ctx->>'epoch' IS DISTINCT FROM p->>'key_epoch' OR p->'recovery_confirmed' IS DISTINCT FROM 'true'::jsonb
      OR p->>'purpose' IS DISTINCT FROM 'recoverCache' THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  IF NOT EXISTS (SELECT FROM public.cache_keys WHERE (owner_id,device_id,id)=(uid,source,(p->>'key_id')::uuid)) THEN
    RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  PERFORM public.classroom_web_mark_cache_device(uid,source,(p->>'key_id')::uuid);
  SELECT * INTO k FROM public.cache_keys WHERE (owner_id,device_id,id)=(uid,source,(p->>'key_id')::uuid) FOR UPDATE;
  IF NOT FOUND OR k.purpose IS DISTINCT FROM (CASE p->>'scope' WHEN 'drafts' THEN 'draft' WHEN 'recording_recovery' THEN 'recording' END)
      OR k.capture_epoch_id IS DISTINCT FROM (p->>'capture_epoch_id')::uuid
      OR k.class_session_id IS DISTINCT FROM (p->>'class_session_id')::uuid THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF k.destroyed_at IS NOT NULL OR k.resolved_at IS NOT NULL OR clock_timestamp()>=k.destroy_at THEN
    RETURN jsonb_build_object('error','GONE'); END IF;
  IF k.revoked_at IS NOT NULL THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  IF k.superseded_at IS NULL THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF (ctx->>'login_at')::timestamptz<=k.superseded_at THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  SELECT * INTO proof FROM public.reauth_proofs WHERE owner_id=uid AND token_hash=p->>'reauth_hash' FOR UPDATE;
  IF NOT FOUND OR proof.session_id<>sid OR proof.device_id<>did OR proof.security_epoch<>(p->>'security_epoch')::bigint
     OR proof.purpose<>'recoverCache' OR proof.target_id<>did OR proof.commitment IS DISTINCT FROM p->>'commitment'
     OR proof.operation_key IS DISTINCT FROM idem OR proof.consumed_at IS NOT NULL THEN
    RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  rec:=public.classroom_web_cache_receipt(uid,'recoverCache',idem,proof.commitment);
  IF rec ? 'error' THEN RETURN rec; END IF;
  n:=clock_timestamp();
  IF n>=k.destroy_at THEN RETURN jsonb_build_object('error','GONE'); END IF;
  IF n>=least(proof.expires_at,proof.verified_at+make_interval(secs=>(ctx->>'reauth_window')::int),(ctx->>'session_end')::timestamptz)
    THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  until_at:=least(n+make_interval(secs=>least(1800,(ctx->>'unlock_window')::int)),(ctx->>'session_end')::timestamptz,k.destroy_at);
  UPDATE public.reauth_proofs SET consumed_at=n WHERE id=proof.id;
  INSERT INTO identity_control.cache_recovery_releases(owner_id,key_id,session_id,expires_at) VALUES(uid,k.id,sid,until_at)
    ON CONFLICT (owner_id,key_id,session_id) DO UPDATE SET expires_at=EXCLUDED.expires_at;
  IF rec IS NULL THEN
    INSERT INTO public.preauth_receipts(context_hash,operation,operation_key,commitment,secret)
      VALUES(uid::text,'recoverCache',idem,proof.commitment,true);
  END IF;
  RETURN jsonb_build_object('expires_at',until_at,'policy_revision',ctx->>'policy_revision','destroy_at',k.destroy_at);
END $$;

CREATE OR REPLACE FUNCTION public.classroom_web_cache_history_report(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=(p->>'owner_id')::uuid; did uuid:=(p->>'device_id')::uuid; idem uuid:=(p->>'operation_key')::uuid;
  kid uuid:=(p->>'key_id')::uuid; pending integer:=(p->>'pending_items')::int; ctx jsonb; binding text; result jsonb; n timestamptz;
BEGIN
  ctx:=public.classroom_web_cache_history_context(p);
  IF ctx ? 'error' THEN RETURN ctx; END IF;
  IF NOT (ctx->>'trusted')::bool AND NOT EXISTS (
      SELECT FROM public.cache_keys WHERE (owner_id,device_id,id)=(uid,did,kid) AND purpose='recording')
    THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  IF pending IS NULL OR pending NOT BETWEEN 0 AND 100000 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM id FROM public.cache_keys WHERE (owner_id,device_id,id)=(uid,did,kid) AND key_version=(ctx->>'epoch')::bigint
    AND purpose IN ('draft','recording') AND superseded_at IS NULL AND revoked_at IS NULL AND destroyed_at IS NULL
    AND (destroy_at IS NULL OR destroy_at>clock_timestamp()) FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  binding:=encode(sha256(convert_to(jsonb_build_array(did,kid,pending)::text,'UTF8')),'hex');
  result:=public.classroom_web_cache_receipt(uid,'reportCachePending',idem,binding);
  n:=clock_timestamp();
  IF n>=(ctx->>'session_end')::timestamptz THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  IF result IS NOT NULL THEN RETURN result; END IF;
  UPDATE public.cache_keys SET reported_pending=pending,reported_at=n WHERE id=kid;
  result:=jsonb_build_object('key_id',kid,'pending_items',pending,'reported_at',n);
  INSERT INTO public.preauth_receipts(context_hash,operation,operation_key,commitment,result)
    VALUES(uid::text,'reportCachePending',idem,binding,result);
  RETURN result;
END $$;
