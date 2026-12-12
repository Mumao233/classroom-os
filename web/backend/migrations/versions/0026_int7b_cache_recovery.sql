-- INT-7b-1. Existing envelopes, key IDs, AAD and closed policy are preserved.
DO $roles$
DECLARE who text;
BEGIN
  FOREACH who IN ARRAY ARRAY['classroom_web_cache_destroyer','classroom_web_cache_recovery_writer',
                             'classroom_web_cache_rewrapper','classroom_web_cache_operator',
                             'classroom_web_session_writer'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=who) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION',who);
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname=who AND
          (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
       OR EXISTS (SELECT FROM pg_roles r JOIN pg_auth_members m
                    ON r.oid=m.member OR (r.oid=m.roleid AND who<>'classroom_web_cache_operator')
                  WHERE r.rolname=who) THEN
      RAISE EXCEPTION 'cache role must be an isolated NOLOGIN role: %',who;
    END IF;
  END LOOP;
  IF EXISTS (WITH RECURSIVE memberships(root,member) AS (
      SELECT rolname,oid FROM pg_roles WHERE rolname IN ('classroom_web_runtime','classroom_web_cache_operator')
      UNION SELECT parent.root,m.member FROM memberships parent JOIN pg_auth_members m ON m.roleid=parent.member
    ) SELECT FROM memberships runtime JOIN memberships operator_group USING(member)
      WHERE runtime.root='classroom_web_runtime' AND operator_group.root='classroom_web_cache_operator') THEN
    RAISE EXCEPTION 'cache KEK operator and runtime must have disjoint memberships';
  END IF;
END $roles$;

-- Establish a consistent 0025 cutover before any writer can overwrite another
-- terminal timestamp. Keep the identity -> cache lock order used by requests.
LOCK TABLE public.users,public.devices,public.auth_sessions IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.cache_keys
  ALTER COLUMN wrapped_dek DROP NOT NULL,
  ADD COLUMN superseded_at timestamptz,
  ADD COLUMN destroy_at timestamptz,
  ADD COLUMN destroyed_at timestamptz,
  ADD COLUMN resolved_at timestamptz,
  ADD COLUMN resolution_outcome text CHECK (resolution_outcome IN ('synced','exported','abandoned')),
  ADD COLUMN reported_pending integer CHECK (reported_pending BETWEEN 0 AND 100000),
  ADD COLUMN reported_at timestamptz,
  ADD COLUMN last_reminder_day integer CHECK (last_reminder_day IN (0,30,60,90,120,150,173,179)),
  ADD CHECK ((wrapped_dek IS NULL)=(destroyed_at IS NOT NULL)),
  ADD CHECK ((superseded_at IS NULL)=(destroy_at IS NULL)),
  ADD CHECK (destroy_at IS NULL OR destroy_at <= superseded_at + interval '4320 hours'),
  ADD CHECK ((resolved_at IS NULL)=(resolution_outcome IS NULL)),
  ADD CHECK (resolved_at IS NULL OR superseded_at IS NOT NULL),
  ADD CHECK ((reported_at IS NULL)=(reported_pending IS NULL));
CREATE INDEX cache_history_deadline ON public.cache_keys(owner_id,destroy_at,id)
  WHERE superseded_at IS NOT NULL AND destroyed_at IS NULL;
CREATE INDEX cache_kek_live ON public.cache_keys(kek_version,id) WHERE destroyed_at IS NULL;

-- Runtime inserts only brand new envelopes, never lifecycle state; current() uses
-- UPDATE(id) solely to take a row lock. The 0011 trigger makes the ID immutable.
REVOKE INSERT ON public.cache_keys FROM classroom_web_runtime;
GRANT INSERT(id,owner_id,device_id,purpose,class_session_id,wrapped_dek,kek_version,key_version)
  ON public.cache_keys TO classroom_web_runtime;

CREATE FUNCTION public.classroom_web_cache_guard_lifetime() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.destroyed_at IS NOT NULL THEN
      RAISE EXCEPTION 'destroyed cache key metadata must be retained' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.destroyed_at IS NOT NULL AND NEW IS DISTINCT FROM OLD
    OR OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at
    OR OLD.destroy_at IS NOT NULL AND (NEW.destroy_at IS NULL OR NEW.destroy_at>OLD.destroy_at)
    OR OLD.resolved_at IS NOT NULL AND (NEW.resolved_at,NEW.resolution_outcome) IS DISTINCT FROM (OLD.resolved_at,OLD.resolution_outcome)
  THEN RAISE EXCEPTION 'cache key retirement is irreversible' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cache_key_lifetime BEFORE UPDATE OR DELETE ON public.cache_keys
  FOR EACH ROW EXECUTE FUNCTION public.classroom_web_cache_guard_lifetime();
REVOKE ALL ON FUNCTION public.classroom_web_cache_guard_lifetime() FROM PUBLIC;

CREATE TABLE identity_control.cache_recovery_releases (
  owner_id uuid NOT NULL,
  key_id uuid NOT NULL,
  session_id uuid NOT NULL,
  released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,key_id,session_id),
  FOREIGN KEY(owner_id,key_id) REFERENCES public.cache_keys(owner_id,id),
  FOREIGN KEY(owner_id,session_id) REFERENCES public.auth_sessions(owner_id,id)
);
ALTER TABLE identity_control.cache_recovery_releases OWNER TO classroom_web_identity_table_owner;
ALTER TABLE identity_control.cache_recovery_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_control.cache_recovery_releases FORCE ROW LEVEL SECURITY;
REVOKE ALL ON identity_control.cache_recovery_releases FROM PUBLIC;
GRANT USAGE ON SCHEMA identity_control TO classroom_web_cache_recovery_writer;
GRANT SELECT,INSERT ON identity_control.cache_recovery_releases TO classroom_web_cache_recovery_writer;
CREATE POLICY cache_releases_owner ON identity_control.cache_recovery_releases TO classroom_web_cache_recovery_writer
  USING(owner_id=nullif(current_setting('app.owner_id',true),'')::uuid)
  WITH CHECK(owner_id=nullif(current_setting('app.owner_id',true),'')::uuid);
GRANT USAGE,CREATE ON SCHEMA public TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer,
  classroom_web_cache_rewrapper,classroom_web_session_writer;

GRANT SELECT,UPDATE(superseded_at,destroy_at,destroyed_at,wrapped_dek,last_reminder_day)
  ON public.cache_keys TO classroom_web_cache_destroyer;
GRANT SELECT,UPDATE(destroy_at,resolved_at,resolution_outcome,reported_at,reported_pending)
  ON public.cache_keys TO classroom_web_cache_recovery_writer;
GRANT SELECT,UPDATE(wrapped_dek,kek_version) ON public.cache_keys TO classroom_web_cache_rewrapper;
CREATE POLICY cache_lifecycle_keys ON public.cache_keys TO classroom_web_cache_destroyer,classroom_web_cache_rewrapper
  USING(true) WITH CHECK(true);
CREATE POLICY cache_recover_keys ON public.cache_keys TO classroom_web_cache_recovery_writer
  USING(owner_id=nullif(current_setting('app.owner_id',true),'')::uuid)
  WITH CHECK(owner_id=nullif(current_setting('app.owner_id',true),'')::uuid);
GRANT SELECT(id,state,deleted_at,role,security_epoch,email_verified_at,updated_at),UPDATE(id) ON public.users
  TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer;
GRANT SELECT,UPDATE(id) ON public.devices TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer;
GRANT SELECT(id,owner_id,device_id,established_at,logical_session_id,security_epoch,idle_deadline,absolute_deadline,revoked_at),
  UPDATE(id) ON public.auth_sessions TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer;
CREATE POLICY cache_history_users ON public.users TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer USING(true);
CREATE POLICY cache_history_devices ON public.devices TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer USING(true);
CREATE POLICY cache_history_sessions ON public.auth_sessions TO classroom_web_cache_destroyer,classroom_web_cache_recovery_writer USING(true);
GRANT SELECT,UPDATE(consumed_at) ON public.reauth_proofs TO classroom_web_cache_recovery_writer;
CREATE POLICY cache_history_proofs ON public.reauth_proofs TO classroom_web_cache_recovery_writer USING(purpose='recoverCache');
GRANT SELECT,INSERT ON public.preauth_receipts TO classroom_web_cache_recovery_writer;
CREATE POLICY cache_history_receipts ON public.preauth_receipts TO classroom_web_cache_recovery_writer
  USING(operation IN ('recoverCache','resolveRecoverableCacheKey','reportCachePending'));
GRANT SELECT,UPDATE(singleton) ON identity_control.cache_policy TO classroom_web_cache_recovery_writer;
GRANT EXECUTE ON FUNCTION public.classroom_web_session_valid(uuid,uuid,uuid,bigint,text) TO classroom_web_cache_recovery_writer;

-- In 0025 revokeDevice overwrote even previously ended sessions; revokeSession
-- could overwrite them too. Restore only an earlier, independently recorded
-- terminal event for a device that actually owns a key. A successful operation
-- receipt distinguishes an executed revoke proof from bulk invalidation of
-- unused proofs. 0025 used that proof's consumed_at for its targeted UPDATE.
-- Logout itself has no receipt. When its original timestamp was overwritten,
-- its transactional audit time is the earliest remaining proof it had ended.
WITH events AS MATERIALIZED (
  SELECT a.subject_id AS owner_id,a.target_id,a.action,a.created_at AS ended
  FROM identity_control.identity_control_audit a
  WHERE a.action IN ('logout','revokeSession','revokeDevice','logoutAll','changePassword','confirmMfa',
    'disableMfa','reset','confirm_email','automatic_confirm')
    OR (a.action='complete' AND a.case_id IS NOT NULL)
  UNION ALL
  SELECT r.owner_id,r.target_id,r.purpose,r.consumed_at
  FROM public.reauth_proofs r JOIN public.auth_sessions actor ON (actor.owner_id,actor.id)=(r.owner_id,r.session_id)
  JOIN public.preauth_receipts rec ON (rec.context_hash,rec.operation,rec.operation_key,rec.commitment)
    =(actor.token_hash,r.purpose,r.operation_key,r.commitment)
  WHERE r.purpose IN ('revokeSession','revokeDevice') AND r.consumed_at IS NOT NULL
), source_devices AS (
  SELECT DISTINCT owner_id,device_id FROM public.cache_keys
), device_ends AS (
  SELECT d.id,min(e.ended) AS ended FROM public.devices d JOIN source_devices k ON (k.owner_id,k.device_id)=(d.owner_id,d.id)
    JOIN events e ON (e.owner_id,e.target_id)=(d.owner_id,d.id) AND e.action='revokeDevice'
    WHERE e.ended>=d.created_at AND e.ended<d.revoked_at GROUP BY d.id
), restore_device_ends AS (
  UPDATE public.devices d SET revoked_at=e.ended FROM device_ends e WHERE d.id=e.id
), session_ends AS (
  SELECT s.id,min(e.ended) AS ended FROM public.auth_sessions s
    JOIN source_devices k ON (k.owner_id,k.device_id)=(s.owner_id,s.device_id)
    JOIN events e ON e.owner_id=s.owner_id AND e.ended>=s.created_at AND e.ended<s.revoked_at
    WHERE (e.action IN ('logout','revokeSession') AND e.target_id=s.id)
      OR (e.action='revokeDevice' AND e.target_id=s.device_id)
      OR e.action IN ('logoutAll','changePassword','confirmMfa','disableMfa','reset','confirm_email','automatic_confirm','complete')
    GROUP BY s.id
  UNION ALL
  SELECT s.id,min(n.created_at) FROM public.auth_sessions s
    JOIN source_devices k ON (k.owner_id,k.device_id)=(s.owner_id,s.device_id)
    JOIN identity_control.identity_revocation_notices n ON n.subject_id=s.owner_id AND n.security_epoch>s.security_epoch
      AND n.created_at>=s.created_at AND n.created_at<coalesce(s.revoked_at,'infinity'::timestamptz)
    GROUP BY s.id
), earliest AS (
  SELECT id,min(ended) AS ended FROM session_ends GROUP BY id
)
UPDATE public.auth_sessions s SET revoked_at=e.ended FROM earliest e WHERE s.id=e.id;

-- Preserve that first end on future writes. A bare epoch advance has the
-- same effect as revoke_derived.
CREATE FUNCTION public.classroom_web_cache_session_first_end() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.revoked_at:=least(OLD.revoked_at,NEW.revoked_at);
  RETURN NEW;
END $$;
CREATE TRIGGER cache_session_first_end BEFORE UPDATE OF revoked_at ON public.auth_sessions
  FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL) EXECUTE FUNCTION public.classroom_web_cache_session_first_end();
CREATE TRIGGER cache_device_first_end BEFORE UPDATE OF revoked_at ON public.devices
  FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL) EXECUTE FUNCTION public.classroom_web_cache_session_first_end();
CREATE FUNCTION public.classroom_web_cache_epoch_ended() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.auth_sessions SET revoked_at=clock_timestamp()
    WHERE owner_id=NEW.id AND security_epoch=OLD.security_epoch AND revoked_at IS NULL;
  RETURN NEW;
END $$;
ALTER FUNCTION public.classroom_web_cache_epoch_ended() OWNER TO classroom_web_session_writer;
CREATE TRIGGER cache_epoch_ended AFTER UPDATE OF security_epoch ON public.users
  FOR EACH ROW WHEN (OLD.security_epoch IS DISTINCT FROM NEW.security_epoch)
  EXECUTE FUNCTION public.classroom_web_cache_epoch_ended();
REVOKE ALL ON FUNCTION public.classroom_web_cache_session_first_end(),public.classroom_web_cache_epoch_ended() FROM PUBLIC;

-- A rotated credential belongs to the original full login. Serialize insertion
-- of a successor on an existing device with the historical-state assessment.
CREATE FUNCTION public.classroom_web_cache_session_successor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE origin timestamptz;
BEGIN
  PERFORM id FROM public.devices WHERE (owner_id,id)=(NEW.owner_id,NEW.device_id) FOR UPDATE;
  SELECT min(established_at) INTO origin FROM public.auth_sessions
    WHERE owner_id=NEW.owner_id AND device_id=NEW.device_id AND logical_session_id=NEW.logical_session_id;
  IF NEW.revoked_at IS NULL AND EXISTS (SELECT FROM public.cache_keys
      WHERE owner_id=NEW.owner_id AND device_id=NEW.device_id AND superseded_at IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot attach a session to a historical cache device' USING ERRCODE='23514';
  END IF;
  NEW.established_at:=coalesce(origin,NEW.established_at);
  RETURN NEW;
END $$;
ALTER FUNCTION public.classroom_web_cache_session_successor() OWNER TO classroom_web_cache_destroyer;
CREATE TRIGGER cache_session_successor BEFORE INSERT ON public.auth_sessions
  FOR EACH ROW EXECUTE FUNCTION public.classroom_web_cache_session_successor();
REVOKE ALL ON FUNCTION public.classroom_web_cache_session_successor() FROM PUBLIC;

CREATE FUNCTION public.classroom_web_mark_cache_device(uid uuid,did uuid,only_key uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE epoch bigint; device_revoked timestamptz; ended timestamptz; n timestamptz;
BEGIN
  SELECT security_epoch INTO epoch FROM public.users WHERE id=uid FOR SHARE;
  SELECT revoked_at INTO device_revoked FROM public.devices WHERE (owner_id,id)=(uid,did) FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM id FROM public.auth_sessions WHERE (owner_id,device_id)=(uid,did) ORDER BY id FOR SHARE;
  n:=clock_timestamp();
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
  UPDATE public.cache_keys SET superseded_at=ended,destroy_at=ended+interval '4320 hours',
      destroyed_at=CASE WHEN purpose='learning' THEN n ELSE destroyed_at END,
      wrapped_dek=CASE WHEN purpose='learning' THEN NULL ELSE wrapped_dek END
    WHERE (owner_id,device_id)=(uid,did) AND superseded_at IS NULL AND destroyed_at IS NULL
      AND (only_key IS NULL OR id=only_key);
END $$;
ALTER FUNCTION public.classroom_web_mark_cache_device(uuid,uuid,uuid) OWNER TO classroom_web_cache_destroyer;
REVOKE ALL ON FUNCTION public.classroom_web_mark_cache_device(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_mark_cache_device(uuid,uuid,uuid) TO classroom_web_cache_recovery_writer;

CREATE FUNCTION public.classroom_web_cache_erase_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.cache_keys SET wrapped_dek=NULL,destroyed_at=clock_timestamp()
    WHERE owner_id=NEW.id AND destroyed_at IS NULL;
  RETURN NEW;
END $$;
ALTER FUNCTION public.classroom_web_cache_erase_owner() OWNER TO classroom_web_cache_destroyer;
REVOKE ALL ON FUNCTION public.classroom_web_cache_erase_owner() FROM PUBLIC;
CREATE TRIGGER cache_erase_owner AFTER UPDATE OF state,deleted_at ON public.users
  FOR EACH ROW WHEN (NEW.state IN ('erasing','erased') OR NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.classroom_web_cache_erase_owner();
-- Includes accounts already sealed at 0025.
UPDATE public.cache_keys k SET wrapped_dek=NULL,destroyed_at=clock_timestamp() FROM public.users u
  WHERE u.id=k.owner_id AND (u.state IN ('erasing','erased') OR u.deleted_at IS NOT NULL);

CREATE FUNCTION public.classroom_web_cache_history_enabled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM identity_control.cache_policy WHERE singleton AND enabled AND history_enabled)
$$;
ALTER FUNCTION public.classroom_web_cache_history_enabled() OWNER TO classroom_web_cache_recovery_writer;
REVOKE ALL ON FUNCTION public.classroom_web_cache_history_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_cache_history_enabled() TO classroom_web_runtime,classroom_web_cache_destroyer;

-- Replace the 0025 entrypoint in place. Even an existing explicit EXECUTE grant
-- can authorize only ordinary current-device unlocks through this function.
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
    IF NOT FOUND OR NOT policy.enabled OR p->>'purpose' IS DISTINCT FROM 'unlockCache'
        THEN RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;
    IF p->>'scope' IS NULL OR p->>'scope' NOT IN ('learning','drafts','recording_recovery')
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
ALTER FUNCTION public.classroom_web_authorize_cache_key(jsonb) OWNER TO classroom_web_session_writer;
REVOKE ALL ON FUNCTION public.classroom_web_authorize_cache_key(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_authorize_cache_key(jsonb) TO classroom_web_runtime;

-- The request transaction already holds the owner and session. Requalify
-- inside the definer boundary too. A policy change waits for in-flight releases.
CREATE FUNCTION public.classroom_web_cache_history_context(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=(p->>'owner_id')::uuid; did uuid:=(p->>'device_id')::uuid; sid uuid:=(p->>'session_id')::uuid;
  policy identity_control.cache_policy%ROWTYPE; login_at timestamptz; until_at timestamptz; epoch bigint; trusted boolean;
BEGIN
  SELECT * INTO policy FROM identity_control.cache_policy WHERE singleton FOR SHARE;
  IF NOT FOUND OR NOT (policy.enabled AND policy.history_enabled) THEN RETURN jsonb_build_object('error','SERVICE_DISABLED'); END IF;
  IF uid IS NULL OR uid IS DISTINCT FROM nullif(current_setting('app.owner_id',true),'')::uuid THEN
    RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  PERFORM id FROM public.users WHERE id=uid AND state='active' AND deleted_at IS NULL AND email_verified_at IS NOT NULL
    AND role=p->>'role' AND security_epoch=(p->>'security_epoch')::bigint FOR SHARE;
  IF NOT FOUND OR NOT public.classroom_web_session_valid(uid,sid,did,(p->>'security_epoch')::bigint,p->>'role') THEN
    RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  SELECT min(original.established_at),least(s.idle_deadline,s.absolute_deadline),d.key_epoch,d.trusted
    INTO login_at,until_at,epoch,trusted FROM public.auth_sessions s
    JOIN public.auth_sessions original ON (original.owner_id,original.device_id,original.logical_session_id)
      =(s.owner_id,s.device_id,s.logical_session_id)
    JOIN public.devices d ON (d.owner_id,d.id)=(s.owner_id,s.device_id)
    WHERE (s.owner_id,s.id,s.device_id)=(uid,sid,did)
    GROUP BY s.id,d.id;
  RETURN jsonb_build_object('login_at',login_at,'session_end',until_at,'epoch',epoch,'trusted',trusted,
    'policy_revision',policy.policy_revision,'reauth_window',policy.reauth_window_seconds,'unlock_window',policy.unlock_window_seconds);
END $$;
ALTER FUNCTION public.classroom_web_cache_history_context(jsonb) OWNER TO classroom_web_cache_recovery_writer;
REVOKE ALL ON FUNCTION public.classroom_web_cache_history_context(jsonb) FROM PUBLIC;

CREATE FUNCTION public.classroom_web_cache_history_list(p jsonb) RETURNS jsonb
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
  SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY page.destroy_at,page.key_id),'[]'::jsonb) INTO items FROM (
    SELECT k.id AS key_id,k.device_id AS source_device_id,d.device_name AS source_device_name,
      CASE k.purpose WHEN 'draft' THEN 'drafts' ELSE 'recording_recovery' END AS scope,k.class_session_id,k.key_version,k.created_at,
      CASE WHEN d.revoked_at<=k.superseded_at THEN 'device_revoked' ELSE 'session_ended' END AS reason,
      k.superseded_at,k.destroy_at,k.reported_pending,(ctx->>'login_at')::timestamptz<=k.superseded_at AS requires_new_login
      FROM public.cache_keys k JOIN public.devices d ON (d.owner_id,d.id)=(uid,k.device_id)
      WHERE k.owner_id=uid AND k.purpose IN ('draft','recording') AND k.resolved_at IS NULL AND k.destroyed_at IS NULL AND k.revoked_at IS NULL
        AND k.destroy_at>clock_timestamp()
        AND (p->>'after_id' IS NULL OR (k.destroy_at,k.id)>((p->>'after_deadline')::timestamptz,(p->>'after_id')::uuid))
      ORDER BY k.destroy_at,k.id LIMIT least(greatest((p->>'limit')::int,1),100)+1
  ) page;
  RETURN jsonb_build_object('items',items);
END $$;

-- Serialize receipts across keys for the same (account, operation, idempotency
-- key). All cached results are nonsecret. A recover receipt stores only a
-- commitment; every new release still consumes a fresh bound proof.
CREATE FUNCTION public.classroom_web_cache_receipt(uid uuid, op text, idem uuid, binding text) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE rec public.preauth_receipts%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(uid::text||op||idem::text,0));
  SELECT * INTO rec FROM public.preauth_receipts WHERE context_hash=uid::text AND operation=op AND operation_key=idem;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF rec.commitment IS DISTINCT FROM binding THEN RETURN jsonb_build_object('error','IDEMPOTENCY_MISMATCH'); END IF;
  RETURN coalesce(rec.result,'{}'::jsonb);
END $$;
ALTER FUNCTION public.classroom_web_cache_receipt(uuid,text,uuid,text) OWNER TO classroom_web_cache_recovery_writer;
REVOKE ALL ON FUNCTION public.classroom_web_cache_receipt(uuid,text,uuid,text) FROM PUBLIC;

CREATE FUNCTION public.classroom_web_cache_history_recover(p jsonb) RETURNS jsonb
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
  INSERT INTO identity_control.cache_recovery_releases(owner_id,key_id,session_id) VALUES(uid,k.id,sid) ON CONFLICT DO NOTHING;
  IF rec IS NULL THEN
    INSERT INTO public.preauth_receipts(context_hash,operation,operation_key,commitment,secret)
      VALUES(uid::text,'recoverCache',idem,proof.commitment,true);
  END IF;
  RETURN jsonb_build_object('expires_at',until_at,'policy_revision',ctx->>'policy_revision','destroy_at',k.destroy_at);
END $$;

CREATE FUNCTION public.classroom_web_cache_history_resolve(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=(p->>'owner_id')::uuid; sid uuid:=(p->>'session_id')::uuid; idem uuid:=(p->>'operation_key')::uuid;
  kid uuid:=(p->>'key_id')::uuid; outcome text:=p->>'outcome'; k public.cache_keys%ROWTYPE;
  ctx jsonb; binding text; result jsonb; n timestamptz; deadline timestamptz;
BEGIN
  ctx:=public.classroom_web_cache_history_context(p);
  IF ctx ? 'error' THEN RETURN ctx; END IF;
  IF p->'resolution_confirmed' IS DISTINCT FROM 'true'::jsonb OR outcome IS NULL OR outcome NOT IN ('synced','exported','abandoned')
    THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  SELECT * INTO k FROM public.cache_keys WHERE (owner_id,id)=(uid,kid) FOR UPDATE;
  IF NOT FOUND OR k.purpose='learning' OR k.superseded_at IS NULL THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF NOT EXISTS (SELECT FROM identity_control.cache_recovery_releases WHERE (owner_id,key_id,session_id)=(uid,kid,sid))
    THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  binding:=encode(sha256(convert_to(jsonb_build_array(kid,outcome,true)::text,'UTF8')),'hex');
  result:=public.classroom_web_cache_receipt(uid,'resolveRecoverableCacheKey',idem,binding);
  n:=clock_timestamp();
  IF n>=(ctx->>'session_end')::timestamptz THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED'); END IF;
  IF result IS NOT NULL THEN RETURN result; END IF;
  IF k.destroyed_at IS NOT NULL OR k.resolved_at IS NOT NULL OR n>=k.destroy_at THEN RETURN jsonb_build_object('error','GONE'); END IF;
  deadline:=least(k.destroy_at,n+interval '24 hours');
  UPDATE public.cache_keys SET resolved_at=n,resolution_outcome=outcome,destroy_at=deadline WHERE id=k.id;
  result:=jsonb_build_object('key_id',kid,'outcome',outcome,'resolved_at',n,'destroy_at',deadline);
  INSERT INTO public.preauth_receipts(context_hash,operation,operation_key,commitment,result)
    VALUES(uid::text,'resolveRecoverableCacheKey',idem,binding,result);
  RETURN result;
END $$;

CREATE FUNCTION public.classroom_web_cache_history_report(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=(p->>'owner_id')::uuid; did uuid:=(p->>'device_id')::uuid; idem uuid:=(p->>'operation_key')::uuid;
  kid uuid:=(p->>'key_id')::uuid; pending integer:=(p->>'pending_items')::int; ctx jsonb; binding text; result jsonb; n timestamptz;
BEGIN
  ctx:=public.classroom_web_cache_history_context(p);
  IF ctx ? 'error' THEN RETURN ctx; END IF;
  IF NOT (ctx->>'trusted')::bool THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  IF pending IS NULL OR pending NOT BETWEEN 0 AND 100000 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM id FROM public.cache_keys WHERE (owner_id,device_id,id)=(uid,did,kid) AND key_version=(ctx->>'epoch')::bigint
    AND purpose IN ('draft','recording') AND superseded_at IS NULL AND revoked_at IS NULL AND destroyed_at IS NULL FOR UPDATE;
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

DO $entrypoints$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['classroom_web_cache_history_list','classroom_web_cache_history_recover',
                       'classroom_web_cache_history_resolve','classroom_web_cache_history_report'] LOOP
    EXECUTE format('ALTER FUNCTION public.%I(jsonb) OWNER TO classroom_web_cache_recovery_writer',name);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%I(jsonb) FROM PUBLIC',name);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(jsonb) TO classroom_web_runtime',name);
  END LOOP;
END $entrypoints$;

CREATE FUNCTION public.classroom_web_cache_rewrap_batch(active text,batch_size int) RETURNS SETOF public.cache_keys
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT k.* FROM public.cache_keys k WHERE k.destroyed_at IS NULL AND k.kek_version<>active
    ORDER BY k.id LIMIT least(greatest(batch_size,1),500)
$$;
CREATE FUNCTION public.classroom_web_cache_rewrap_cas(key_id uuid,old_version text,old_envelope bytea,new_version text,new_envelope bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.cache_keys SET wrapped_dek=new_envelope,kek_version=new_version
   WHERE id=key_id AND destroyed_at IS NULL AND kek_version=old_version AND wrapped_dek=old_envelope
     AND new_version<>old_version AND octet_length(new_envelope)=61;
  RETURN FOUND;
END $$;
CREATE FUNCTION public.classroom_web_cache_kek_remaining(version text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT count(*) FROM public.cache_keys WHERE destroyed_at IS NULL AND kek_version=version
$$;
CREATE FUNCTION public.classroom_web_cache_keks_available(versions text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT NOT EXISTS (SELECT FROM public.cache_keys WHERE destroyed_at IS NULL AND (kek_version=ANY(versions)) IS NOT TRUE)
$$;
ALTER FUNCTION public.classroom_web_cache_rewrap_batch(text,int) OWNER TO classroom_web_cache_rewrapper;
ALTER FUNCTION public.classroom_web_cache_rewrap_cas(uuid,text,bytea,text,bytea) OWNER TO classroom_web_cache_rewrapper;
ALTER FUNCTION public.classroom_web_cache_kek_remaining(text) OWNER TO classroom_web_cache_rewrapper;
ALTER FUNCTION public.classroom_web_cache_keks_available(text[]) OWNER TO classroom_web_cache_rewrapper;
REVOKE ALL ON FUNCTION public.classroom_web_cache_rewrap_batch(text,int),public.classroom_web_cache_rewrap_cas(uuid,text,bytea,text,bytea),
  public.classroom_web_cache_kek_remaining(text),public.classroom_web_cache_keks_available(text[]) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO classroom_web_cache_operator;
GRANT EXECUTE ON FUNCTION public.classroom_web_cache_rewrap_batch(text,int),public.classroom_web_cache_rewrap_cas(uuid,text,bytea,text,bytea),
  public.classroom_web_cache_kek_remaining(text) TO classroom_web_cache_operator;
GRANT EXECUTE ON FUNCTION public.classroom_web_cache_keks_available(text[]) TO classroom_web_runtime;
REVOKE CREATE ON SCHEMA public FROM classroom_web_cache_destroyer,classroom_web_cache_recovery_writer,
  classroom_web_cache_rewrapper,classroom_web_session_writer;
