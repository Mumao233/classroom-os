ALTER TABLE public.devices DROP CONSTRAINT devices_trusted_check;
REVOKE INSERT,UPDATE ON public.devices FROM classroom_web_session_writer;
GRANT INSERT(id,owner_id,device_name),UPDATE(revoked_at,key_epoch,revision,updated_at,last_seen) ON public.devices TO classroom_web_session_writer;
ALTER TABLE identity_control.cache_policy DROP CONSTRAINT cache_policy_check;
ALTER TABLE identity_control.cache_policy ADD CONSTRAINT cache_policy_check CHECK (NOT enabled OR (policy_revision IS NOT NULL AND char_length(policy_revision) BETWEEN 1 AND 64
        AND unlock_window_seconds IS NOT NULL AND reauth_window_seconds IS NOT NULL
        AND unlock_window_seconds BETWEEN 1 AND 1800 AND reauth_window_seconds BETWEEN 1 AND 600));
UPDATE identity_control.cache_policy SET unlock_window_seconds=1800;

CREATE FUNCTION public.int7_untrust_revoked() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.revoked_at IS NOT NULL THEN NEW.trusted:=false;END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.int7_untrust_revoked() FROM PUBLIC;
CREATE TRIGGER int7_untrust_revoked BEFORE UPDATE OF revoked_at ON public.devices FOR EACH ROW EXECUTE FUNCTION public.int7_untrust_revoked();
GRANT SELECT(owner_id,revoked_at,key_epoch,revision),UPDATE(revoked_at,key_epoch,revision,updated_at) ON public.devices TO classroom_web_eraser;
CREATE POLICY eraser_revoke_devices ON public.devices TO classroom_web_eraser USING(owner_id=nullif(current_setting('app.owner_id',true),'')::uuid);
-- An independent commit before the ledger PUT survives a crash or a failed seal.
-- No foreign key: the authorizing transaction already holds the user's write lock.
CREATE TABLE pr11c_feedback.account_append_guards (
  owner_id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  submitting_xid xid8 NOT NULL,
  server_started_at timestamptz NOT NULL DEFAULT pg_postmaster_start_time()
);
GRANT SELECT, INSERT, DELETE ON pr11c_feedback.account_append_guards TO classroom_web_eraser;

CREATE FUNCTION public.classroom_web_guard_account_append(target uuid, request uuid, submitting xid8, armed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
BEGIN
  IF armed IS NULL OR pg_xact_status(submitting) IS DISTINCT FROM 'in progress' THEN
    RAISE EXCEPTION 'live submitting transaction required' USING ERRCODE='42501';
  END IF;
  IF armed THEN
    INSERT INTO pr11c_feedback.account_append_guards(owner_id,request_id,submitting_xid)
      VALUES(target,request,submitting);
  ELSE
    -- Only the known non-append can cancel this attempt before its proof rolls back.
    -- Once the submitting transaction ends, this interface cannot reopen admission.
    DELETE FROM pr11c_feedback.account_append_guards
      WHERE owner_id=target AND request_id=request AND submitting_xid=submitting
        AND server_started_at=pg_postmaster_start_time();
    IF NOT FOUND THEN RAISE EXCEPTION 'account append guard missing'; END IF;
  END IF;
END
$guard$;

CREATE FUNCTION public.classroom_web_unsealed_account_append() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $guard$
  SELECT EXISTS (SELECT FROM pr11c_feedback.account_append_guards g
    WHERE g.server_started_at<>pg_postmaster_start_time()
       OR pg_visible_in_snapshot(g.submitting_xid,pg_current_snapshot()))
$guard$;
GRANT CREATE ON SCHEMA public TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_guard_account_append(uuid,uuid,xid8,boolean) OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_unsealed_account_append() OWNER TO classroom_web_eraser;
REVOKE CREATE ON SCHEMA public FROM classroom_web_eraser;
REVOKE ALL ON FUNCTION public.classroom_web_guard_account_append(uuid,uuid,xid8,boolean),
  public.classroom_web_unsealed_account_append() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_guard_account_append(uuid,uuid,xid8,boolean),
  public.classroom_web_unsealed_account_append() TO classroom_web_deletion_worker;
-- Match the existing feedback projection's direct admission subquery. Its owner
-- can inspect only xid/startup; readers of the view need no additional function grants.
GRANT SELECT (submitting_xid,server_started_at) ON pr11c_feedback.account_append_guards TO classroom_web_feedback_projection;
CREATE POLICY feedback_account_append_guard ON public.feedback_reports AS RESTRICTIVE
  FOR SELECT TO classroom_web_feedback_projection USING (NOT EXISTS (
    SELECT 1 FROM pr11c_feedback.account_append_guards g WHERE g.server_started_at<>pg_postmaster_start_time()
       OR pg_visible_in_snapshot(g.submitting_xid,pg_current_snapshot())));

-- Both opening a gate and using the resulting admission check the same durable guard.
-- A request in progress owns its account lock; its marker stays invisible to this check
-- until its transaction ends. Seal + marker removal commit together.
CREATE OR REPLACE FUNCTION public.classroom_web_open_deletion_gate(verification xid8) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
BEGIN
    LOCK TABLE pr11c_feedback.deletion_admission IN SHARE ROW EXCLUSIVE MODE;
    IF public.classroom_web_unsealed_account_append() OR current_setting('transaction_isolation') <> 'read committed' OR pg_is_in_recovery() OR NOT EXISTS (
        SELECT FROM pr11c_feedback.deletion_admission a JOIN pg_database d ON d.oid=a.database_oid
        WHERE d.datname=current_database() AND a.gate_relation_oid=0 AND a.server_started_at=pg_postmaster_start_time()
          AND a.admitted_xid=verification AND a.xmin=a.admitted_xid::xid) THEN
        RETURN false;
    END IF;
    PERFORM public.classroom_web_feedback_admit(true);
    RETURN true;
END
$gate$;

CREATE OR REPLACE FUNCTION public.classroom_web_deletion_admission() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
    SELECT a.admitted_xid::text FROM pr11c_feedback.deletion_admission a JOIN pg_database d ON d.oid=a.database_oid
     WHERE NOT public.classroom_web_unsealed_account_append() AND current_setting('transaction_isolation')='read committed' AND NOT pg_is_in_recovery()
       AND d.datname=current_database() AND a.gate_relation_oid='pr11c_feedback.deletion_admission'::regclass::oid
       AND a.server_started_at=pg_postmaster_start_time() AND a.xmin=a.admitted_xid::xid
$gate$;

CREATE OR REPLACE FUNCTION public.classroom_web_seal_account(request uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE target uuid := nullif(current_setting('app.owner_id', true), '')::uuid;
        n timestamptz := clock_timestamp();
BEGIN
  IF target IS NULL OR request IS NULL OR NOT EXISTS (SELECT FROM public.deletion_tombstones t
      WHERE t.owner_id = target AND t.resource_type = 'account' AND t.resource_id = target AND t.request_id = request) THEN
    RAISE EXCEPTION 'account tombstone required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.users u SET state = 'erasing', security_epoch = u.security_epoch + 1,
      revision = u.revision + 1, updated_at = n
    WHERE u.id = target AND u.state = 'active' AND u.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'owner unavailable' USING ERRCODE = '42501';
  END IF;
  UPDATE public.devices SET revoked_at=n,key_epoch=key_epoch+1,revision=revision+1,updated_at=n
    WHERE owner_id=target AND revoked_at IS NULL;
  PERFORM identity_api.revoke_derived(target);
  DELETE FROM pr11c_feedback.account_append_guards WHERE owner_id=target AND request_id=request;
END
$fn$;
CREATE OR REPLACE FUNCTION public.classroom_web_authorize_cache_key(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_control,public,pg_temp AS $f$
DECLARE uid uuid:=(p->>'owner_id')::uuid;did uuid:=(p->>'device_id')::uuid;
    sid uuid:=(p->>'session_id')::uuid;d public.devices%ROWTYPE;r public.reauth_proofs%ROWTYPE;
    policy identity_control.cache_policy%ROWTYPE;n timestamptz;until_at timestamptz;
BEGIN
    IF uid IS DISTINCT FROM nullif(current_setting('app.owner_id',true),'')::uuid THEN RETURN NULL;END IF;
    PERFORM id FROM public.users WHERE id=uid AND state='active' AND deleted_at IS NULL
        AND email_verified_at IS NOT NULL AND security_epoch=(p->>'security_epoch')::bigint AND role=p->>'role' FOR SHARE;
    IF NOT FOUND OR NOT public.classroom_web_session_valid(uid,sid,did,(p->>'security_epoch')::bigint,p->>'role') THEN RETURN NULL;END IF;
    SELECT * INTO policy FROM identity_control.cache_policy WHERE singleton FOR SHARE;
    IF NOT FOUND OR NOT policy.enabled OR (p->>'purpose'='recoverCache' AND NOT policy.history_enabled)
        THEN RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;
    IF p->>'purpose' IS NULL OR p->>'scope' IS NULL OR p->>'purpose' NOT IN ('unlockCache','recoverCache') OR p->>'scope' NOT IN ('learning','drafts','recording_recovery')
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
CREATE OR REPLACE FUNCTION identity_api.issue_reauth(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity_control,public,pg_temp AS $f$
DECLARE s jsonb;a public.auth_challenges%ROWTYPE;n timestamptz;until_at timestamptz;purpose text:=p->>'purpose';risk_window interval;
BEGIN
  s:=identity_api.lock_account(p);IF s IS NULL THEN RETURN NULL;END IF;
  SELECT * INTO a FROM public.auth_challenges WHERE token_hash=p->>'proof_hash' AND kind='verified' AND owner_id=(s->>'owner_id')::uuid FOR UPDATE;
  n:=clock_timestamp();
  IF a.id IS NULL OR a.consumed_at IS NOT NULL OR n>=a.expires_at OR a.security_epoch<>(s->>'epoch')::bigint
    OR a.scope->>'mode'<>'reauth' OR a.scope->>'binding' IS DISTINCT FROM p->>'commitment' THEN RETURN NULL;END IF;
  IF purpose IN('logoutAll','revokeSession','revokeDevice','trustDevice') THEN risk_window:=CASE WHEN s->>'role'='admin' THEN interval '300 seconds' ELSE interval '600 seconds' END;
  ELSIF purpose IN('changePassword','requestEmailChange') THEN risk_window:=interval '300 seconds';
  ELSIF purpose IN('enrollMfa','confirmMfa') THEN
    risk_window:=CASE WHEN EXISTS(SELECT FROM public.mfa_credentials WHERE owner_id=a.owner_id AND state='active') THEN interval '120 seconds' ELSE interval '300 seconds' END;
  ELSIF purpose IN('disableMfa','rotateRecoveryCodes','deleteAccount') THEN risk_window:=interval '120 seconds';
  ELSIF purpose IN('unlockCache','recoverCache') THEN
    SELECT make_interval(secs=>least(reauth_window_seconds,CASE WHEN s->>'role'='admin' THEN 300 ELSE 600 END))
      INTO risk_window FROM identity_control.cache_policy WHERE singleton AND enabled
      AND (purpose<>'recoverCache' OR history_enabled) FOR SHARE;
    IF risk_window IS NULL OR p->>'target_kind'<>'device' OR (p->>'target_id')::uuid<>(s->>'device_id')::uuid
      THEN RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;
  ELSE RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;
  IF purpose='trustDevice' AND (p->>'target_kind' IS DISTINCT FROM 'device' OR p->>'target_id' IS DISTINCT FROM s->>'device_id') THEN RETURN NULL;END IF;
  IF purpose='deleteAccount' AND (p->>'target_kind' IS DISTINCT FROM 'account' OR p->>'target_id' IS DISTINCT FROM s->>'owner_id') THEN RETURN NULL;END IF;
  IF p->>'target_kind'='account' AND (p->>'target_id')::uuid<>a.owner_id THEN RETURN NULL;END IF;
  IF purpose='revokeSession' AND NOT EXISTS(SELECT FROM public.auth_sessions WHERE owner_id=a.owner_id AND id=(p->>'target_id')::uuid AND id<>(s->>'session_id')::uuid) THEN RETURN NULL;END IF;
  IF purpose IN('revokeDevice','trustDevice') AND NOT EXISTS(SELECT FROM public.devices WHERE owner_id=a.owner_id AND id=(p->>'target_id')::uuid AND revoked_at IS NULL) THEN RETURN NULL;END IF;
  IF purpose='confirmMfa' AND NOT EXISTS(SELECT FROM public.mfa_credentials WHERE owner_id=a.owner_id AND id=(p->>'target_id')::uuid AND state='pending') THEN RETURN NULL;END IF;
  -- Policy locking may wait. Recheck the verified challenge and session deadlines
  -- after every qualification lock, immediately before issuing a proof.
  n:=clock_timestamp();
  IF n>=a.expires_at THEN RETURN NULL;END IF;
  until_at:=least((a.scope->>'verified_at')::timestamptz+risk_window,(s->>'expires_at')::timestamptz);
  IF n>=until_at THEN RETURN NULL;END IF;
  INSERT INTO public.reauth_proofs(id,owner_id,session_id,device_id,security_epoch,token_hash,purpose,target_id,commitment,operation_key,verified_at,expires_at)
    VALUES((p->>'id')::uuid,a.owner_id,(s->>'session_id')::uuid,(s->>'device_id')::uuid,a.security_epoch,p->>'reauth_hash',purpose,(p->>'target_id')::uuid,p->>'commitment',(p->>'operation_key')::uuid,(a.scope->>'verified_at')::timestamptz,until_at);
  UPDATE public.auth_challenges SET consumed_at=n WHERE id=a.id;
  RETURN jsonb_build_object('expires_at',until_at);
END $f$;

DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='classroom_web_trust_writer') THEN
    CREATE ROLE classroom_web_trust_writer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='classroom_web_trust_writer' AND
       (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
     OR EXISTS (SELECT FROM pg_roles r JOIN pg_auth_members m ON r.oid IN (m.roleid,m.member)
                 WHERE r.rolname='classroom_web_trust_writer') THEN
    RAISE EXCEPTION 'trust function owner must be an isolated NOLOGIN role';
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO classroom_web_trust_writer;
GRANT USAGE,CREATE ON SCHEMA identity_api TO classroom_web_trust_writer;
GRANT EXECUTE ON FUNCTION identity_api.lock_account(jsonb) TO classroom_web_trust_writer;
GRANT SELECT,UPDATE(trusted,device_name,revision,updated_at) ON public.devices TO classroom_web_trust_writer;
GRANT SELECT,UPDATE(consumed_at) ON public.reauth_proofs TO classroom_web_trust_writer;
GRANT SELECT,INSERT ON public.preauth_receipts TO classroom_web_trust_writer;
CREATE POLICY int7_trust_devices ON public.devices TO classroom_web_trust_writer USING(true) WITH CHECK(true);
CREATE POLICY int7_trust_proofs ON public.reauth_proofs TO classroom_web_trust_writer USING(purpose='trustDevice');
CREATE POLICY int7_trust_receipts ON public.preauth_receipts TO classroom_web_trust_writer USING(operation='trustDevice');
CREATE FUNCTION identity_api.trust_current_device(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s jsonb;answer jsonb;r public.reauth_proofs%ROWTYPE;receipt public.preauth_receipts%ROWTYPE;n timestamptz;
BEGIN
  s:=identity_api.lock_account(p);IF s IS NULL THEN RETURN NULL;END IF;
  PERFORM id FROM public.devices WHERE id=(s->>'device_id')::uuid FOR UPDATE;
  SELECT * INTO r FROM public.reauth_proofs WHERE token_hash=p->>'reauth_hash' FOR UPDATE;
  n:=clock_timestamp();
  IF r.id IS NULL OR r.purpose<>'trustDevice' OR r.owner_id<>(s->>'owner_id')::uuid OR r.session_id<>(s->>'session_id')::uuid
    OR r.device_id<>(s->>'device_id')::uuid OR r.target_id<>r.device_id OR r.security_epoch<>(s->>'epoch')::bigint
    OR r.commitment IS DISTINCT FROM p->>'commitment' OR r.operation_key IS DISTINCT FROM (p->>'operation_key')::uuid
    OR n>=(s->>'expires_at')::timestamptz THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED');END IF;
  -- lock_account serializes every session of this owner. The commitment includes the target device.
  SELECT * INTO receipt FROM public.preauth_receipts WHERE operation='trustDevice'
    AND context_hash=s->>'owner_id' AND operation_key=r.operation_key;
  IF FOUND THEN
    IF receipt.commitment IS DISTINCT FROM r.commitment THEN RETURN jsonb_build_object('error','IDEMPOTENCY_MISMATCH');END IF;
    RETURN receipt.result;
  END IF;
  IF r.consumed_at IS NOT NULL OR n>=r.expires_at THEN RETURN jsonb_build_object('error','REAUTH_REQUIRED');END IF;
  UPDATE public.devices d SET trusted=true,device_name=p->>'device_name',updated_at=n,revision=revision+1
    WHERE id=r.device_id AND owner_id=r.owner_id AND revoked_at IS NULL RETURNING to_jsonb(d)-'owner_id'-'last_seen' INTO STRICT answer;
  UPDATE public.reauth_proofs SET consumed_at=n WHERE id=r.id;
  INSERT INTO public.preauth_receipts(context_hash,operation,operation_key,commitment,result) VALUES(s->>'owner_id','trustDevice',r.operation_key,r.commitment,answer);
  RETURN answer;
END $$;
ALTER FUNCTION identity_api.trust_current_device(jsonb) OWNER TO classroom_web_trust_writer;
REVOKE CREATE ON SCHEMA identity_api FROM classroom_web_trust_writer;
REVOKE ALL ON FUNCTION identity_api.trust_current_device(jsonb) FROM PUBLIC;

CREATE FUNCTION public.classroom_web_confirm_account_erasure(p jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s jsonb;n timestamptz;r public.reauth_proofs%ROWTYPE;
BEGIN
  s:=identity_api.lock_account(p);
  IF s IS NULL OR s->>'owner_id' IS DISTINCT FROM current_setting('app.owner_id',true) THEN RETURN false;END IF;
  SELECT * INTO r FROM public.reauth_proofs WHERE token_hash=p->>'reauth_hash' AND owner_id=(s->>'owner_id')::uuid FOR UPDATE;
  n:=clock_timestamp();
  IF r.id IS NULL OR r.purpose<>'deleteAccount' OR r.session_id<>(s->>'session_id')::uuid OR r.device_id<>(s->>'device_id')::uuid
    OR r.security_epoch<>(s->>'epoch')::bigint OR r.target_id<>r.owner_id OR r.operation_key IS DISTINCT FROM (p->>'operation_key')::uuid
    OR r.commitment IS DISTINCT FROM p->>'commitment' OR r.consumed_at IS NOT NULL
    OR n>=least(r.expires_at,r.verified_at+interval '120 seconds',(s->>'expires_at')::timestamptz) THEN RETURN false;END IF;
  UPDATE public.reauth_proofs SET consumed_at=n WHERE id=r.id;
  RETURN true;
END $$;
CREATE FUNCTION public.classroom_web_trusted_cache_enabled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT FROM identity_control.cache_policy WHERE singleton AND enabled)
$$;
GRANT CREATE ON SCHEMA public TO classroom_web_session_writer;
ALTER FUNCTION public.classroom_web_confirm_account_erasure(jsonb) OWNER TO classroom_web_session_writer;
ALTER FUNCTION public.classroom_web_trusted_cache_enabled() OWNER TO classroom_web_session_writer;
REVOKE CREATE ON SCHEMA public FROM classroom_web_session_writer;
REVOKE ALL ON FUNCTION public.classroom_web_confirm_account_erasure(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.classroom_web_trusted_cache_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_confirm_account_erasure(jsonb) TO classroom_web_runtime;
GRANT EXECUTE ON FUNCTION public.classroom_web_trusted_cache_enabled() TO classroom_web_runtime;
