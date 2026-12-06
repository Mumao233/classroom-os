-- INT fix F (Astra-reviewed design in docs/web-alpha/int-fix/DESIGN.md).
-- Every authenticated request validates its session in a short identity transaction
-- that may wait at most 500 ms for the session row. That row used to be locked FOR
-- UPDATE by validation itself and by every successful business transaction until its
-- commit, so one slow request made the others of the same session fail with 503.
-- Validation now shares the row; activity renews the idle deadline at most once a
-- minute. Lock order stays users -> devices -> auth_sessions.

CREATE OR REPLACE FUNCTION identity_api.validate_session(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_control,public,pg_temp AS $f$
DECLARE s public.auth_sessions%ROWTYPE;u record;d record;n timestamptz;
  touching boolean:=coalesce((p->>'touch')::boolean,false);
BEGIN
  SELECT * INTO s FROM public.auth_sessions WHERE token_hash=p->>'token_hash';
  IF s.id IS NULL THEN RETURN NULL;END IF;
  SELECT id,role,state,security_epoch,deleted_at,email_verified_at,normalized_email,profile,revision,created_at,updated_at INTO u FROM public.users WHERE id=s.owner_id FOR SHARE;
  SELECT id,revoked_at INTO d FROM public.devices WHERE owner_id=u.id AND id=s.device_id FOR SHARE;
  -- A caller that writes this session afterwards (a touch, a logout) takes UPDATE at the
  -- first acquisition: two callers must never both share the row and then upgrade.
  IF touching OR coalesce((p->>'for_update')::boolean,false) THEN
    SELECT * INTO s FROM public.auth_sessions WHERE id=s.id FOR UPDATE;
  ELSE
    -- Still blocks a concurrent revocation until this check is over.
    SELECT * INTO s FROM public.auth_sessions WHERE id=s.id FOR SHARE;
  END IF;
  n:=clock_timestamp();
  IF u.state<>'active' OR u.deleted_at IS NOT NULL OR u.email_verified_at IS NULL OR d.id IS NULL OR d.revoked_at IS NOT NULL OR s.revoked_at IS NOT NULL
    OR s.role<>u.role OR s.security_epoch<>u.security_epoch OR n>=least(s.idle_deadline,s.absolute_deadline)
    OR (u.role='admin' AND s.mfa_level<>'totp')
    OR (s.mfa_level='totp' AND NOT EXISTS(SELECT FROM public.mfa_credentials WHERE owner_id=u.id AND id=s.factor_id AND state='active')) THEN RETURN NULL;END IF;
  IF touching THEN
    UPDATE public.auth_sessions SET idle_deadline=least(absolute_deadline,n+CASE WHEN role='admin' THEN interval '15 minutes' ELSE interval '14 days' END),updated_at=n WHERE id=s.id RETURNING * INTO s;
  END IF;
  RETURN jsonb_build_object('owner_id',u.id,'session_id',s.id,'device_id',s.device_id,'epoch',u.security_epoch,'role',u.role,'mfa_level',s.mfa_level,
    'expires_at',least(s.idle_deadline,s.absolute_deadline),'absolute_deadline',s.absolute_deadline,
    'user',jsonb_build_object('id',u.id,'role',u.role,'status','active','revision',u.revision,'created_at',u.created_at,'updated_at',u.updated_at,'email',u.normalized_email,
      'nickname',coalesce(u.profile->>'nickname',''),'school',coalesce(u.profile->>'school',''),'major',coalesce(u.profile->>'major',''),
      'mfa_enabled',EXISTS(SELECT FROM public.mfa_credentials WHERE owner_id=u.id AND state='active')));
END $f$;

CREATE OR REPLACE FUNCTION identity_api.revoke_session(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_control,public,pg_temp AS $f$
DECLARE s jsonb;
BEGIN
  -- The session row is updated below: lock it for update from the start (no touch).
  s:=identity_api.validate_session(p-'touch'||jsonb_build_object('for_update',true));
  IF s IS NULL THEN RETURN NULL;END IF;
  UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=(s->>'session_id')::uuid;
  INSERT INTO identity_control.identity_control_audit(id,actor_id,subject_id,action,target_id)
    VALUES((p->>'audit_id')::uuid,(s->>'owner_id')::uuid,(s->>'owner_id')::uuid,'logout',(s->>'session_id')::uuid);
  RETURN '{}'::jsonb;
END $f$;

CREATE OR REPLACE FUNCTION public.classroom_web_touch_session(uid uuid,sid uuid,did uuid,epoch bigint,expected_role text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $f$
DECLARE s public.auth_sessions%ROWTYPE;d record;n timestamptz;due boolean;
BEGIN
  IF uid IS DISTINCT FROM nullif(current_setting('app.owner_id',true),'')::uuid THEN RETURN false;END IF;
  SELECT id,revoked_at INTO d FROM public.devices WHERE owner_id=uid AND id=did FOR SHARE;
  -- Unlocked read, used only to choose the lock: the idle deadline is renewed at most
  -- once a minute. Taking UPDATE only then (never SHARE first) avoids an upgrade deadlock.
  SELECT a.updated_at<=clock_timestamp()-interval '60 seconds' INTO due
    FROM public.auth_sessions a WHERE a.owner_id=uid AND a.id=sid AND a.device_id=did;
  IF coalesce(due,false) THEN
    SELECT * INTO s FROM public.auth_sessions WHERE owner_id=uid AND id=sid AND device_id=did FOR UPDATE;
  ELSE
    SELECT * INTO s FROM public.auth_sessions WHERE owner_id=uid AND id=sid AND device_id=did FOR SHARE;
  END IF;
  -- Validity is judged on the locked row, at the database's current time.
  n:=clock_timestamp();
  IF d.id IS NULL OR d.revoked_at IS NOT NULL OR s.id IS NULL OR s.revoked_at IS NOT NULL OR s.security_epoch<>epoch OR s.role<>expected_role
    OR n>=least(s.idle_deadline,s.absolute_deadline) OR (s.mfa_level='totp' AND NOT EXISTS(SELECT FROM public.mfa_credentials WHERE owner_id=uid AND id=s.factor_id AND state='active')) THEN RETURN false;END IF;
  -- Under UPDATE, write only if another request has not renewed it meanwhile.
  IF coalesce(due,false) AND s.updated_at<=n-interval '60 seconds' THEN
    UPDATE public.auth_sessions SET idle_deadline=least(absolute_deadline,n+CASE WHEN role='admin' THEN interval '15 minutes' ELSE interval '14 days' END),updated_at=n WHERE id=sid AND owner_id=uid;
  END IF;
  RETURN true;
END $f$;
