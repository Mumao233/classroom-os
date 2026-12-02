-- Observe only committed renewals. Claims, completions and idle workers are not heartbeats.
ALTER TABLE public.tasks ADD COLUMN worker_heartbeat_at timestamptz;
CREATE FUNCTION public.classroom_web_stamp_heartbeat() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.worker_heartbeat_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER classroom_web_stamp_heartbeat BEFORE UPDATE OF lease_expires_at ON public.tasks
FOR EACH ROW WHEN (OLD.leased_by IS NOT NULL AND OLD.leased_by=NEW.leased_by
  AND OLD.lease_token=NEW.lease_token AND NEW.lease_expires_at IS NOT NULL
  AND OLD.lease_expires_at IS DISTINCT FROM NEW.lease_expires_at)
EXECUTE FUNCTION public.classroom_web_stamp_heartbeat();
REVOKE ALL ON FUNCTION public.classroom_web_stamp_heartbeat() FROM PUBLIC;

-- Successful backup confirmations are written by the trusted backup operator.
CREATE TABLE public.classroom_backup_confirmations (completed_at timestamptz PRIMARY KEY);
REVOKE ALL ON public.classroom_backup_confirmations FROM PUBLIC,classroom_web_runtime;
GRANT SELECT(completed_at) ON public.classroom_backup_confirmations TO classroom_web_session_writer;
GRANT SELECT(state,created_at,worker_heartbeat_at) ON public.tasks TO classroom_web_session_writer;
GRANT SELECT(state) ON public.deletion_requests,public.asr_streams TO classroom_web_session_writer;
CREATE POLICY admin_health ON public.tasks FOR SELECT TO classroom_web_session_writer USING (true);
CREATE POLICY admin_health ON public.deletion_requests FOR SELECT TO classroom_web_session_writer USING (true);
CREATE POLICY admin_health ON public.asr_streams FOR SELECT TO classroom_web_session_writer USING (true);

-- An erased account's identity must leave the audit projection with it.
GRANT SELECT(resource_type,resource_id) ON public.deletion_tombstones TO classroom_web_session_writer;
CREATE POLICY admin_audit_target ON public.deletion_tombstones FOR SELECT TO classroom_web_session_writer
  USING (resource_type='account');

-- The ledger is an independently installed extension. Support either installation order.
DO $$
BEGIN
  IF to_regclass('billing_control.audit') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA billing_control TO classroom_web_session_writer;
    GRANT SELECT(id,actor_id,op_id,action,reason,created_at) ON billing_control.audit TO classroom_web_session_writer;
  END IF;
END $$;

GRANT CREATE ON SCHEMA public TO classroom_web_session_writer;
CREATE FUNCTION public.classroom_web_admin_awaits_totp(preauth_hash text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (SELECT FROM public.auth_challenges pre JOIN public.auth_challenges challenge
      ON challenge.parent_hash=pre.token_hash JOIN public.users u ON u.id=challenge.owner_id
    WHERE pre.token_hash=preauth_hash AND pre.kind='preauth' AND challenge.kind='login_mfa'
      AND pre.consumed_at IS NULL AND challenge.consumed_at IS NULL
      AND statement_timestamp()<least(pre.expires_at,challenge.expires_at)
      AND u.role='admin' AND u.state='active' AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
      AND u.security_epoch=challenge.security_epoch AND u.password_hash=challenge.scope->>'password_hash')
$$;
ALTER FUNCTION public.classroom_web_admin_awaits_totp(text) OWNER TO classroom_web_session_writer;
REVOKE ALL ON FUNCTION public.classroom_web_admin_awaits_totp(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_admin_awaits_totp(text) TO classroom_web_runtime;

CREATE FUNCTION public.classroom_web_admin_observe(session_hash text, operation text,
    page_size integer, anchor_time timestamptz, anchor_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  session_data jsonb;
  observed timestamptz := statement_timestamp();
  answer jsonb;
BEGIN
  session_data := identity_api.validate_session(jsonb_build_object('token_hash',session_hash,'touch',false));
  IF session_data IS NULL THEN RETURN jsonb_build_object('error','UNAUTHENTICATED'); END IF;
  IF session_data->>'role'<>'admin' OR session_data->>'mfa_level'<>'totp' THEN
    RETURN jsonb_build_object('error','FORBIDDEN');
  END IF;
  IF operation='adminGetHealth' THEN
    SELECT jsonb_build_object('checked_at',observed,'database','healthy',
      'oldest_queued_seconds',greatest(0,floor(extract(epoch FROM
        observed-min(created_at) FILTER (WHERE state='queued'))))::bigint,
      'unknown_task_count',count(*) FILTER (WHERE state='unknown'),
      'worker_heartbeat_at',max(worker_heartbeat_at),
      'pending_delete_count',(SELECT count(*) FROM public.deletion_requests WHERE state IN ('access_revoked','pending')),
      'failed_delete_count',(SELECT count(*) FROM public.deletion_requests WHERE state='failed'),
      'active_asr_streams',(SELECT count(*) FROM public.asr_streams WHERE state IN ('idle','streaming','catching_up','draining')),
      'last_backup_at',(SELECT max(completed_at) FROM public.classroom_backup_confirmations))
    INTO answer FROM public.tasks;
  ELSIF operation='adminListAudit' AND page_size BETWEEN 1 AND 100 THEN
    WITH records AS (
      SELECT a.id,a.actor_id,a.action AS operation,
        CASE a.action WHEN 'adminUpdateUser' THEN 'user' ELSE 'invitation' END AS target_type,
        a.target_id,a.reason,a.created_at
      FROM identity_control.identity_control_audit a WHERE a.action IN
        ('adminUpdateUser','adminCreateInvitation','adminRevokeInvitation','adminReissueInvitation')
      UNION ALL
      SELECT a.id,a.actor_id,receipt.operation,
        CASE a.action WHEN 'switches' THEN 'platform' ELSE 'user' END,
        CASE a.action WHEN 'quota_adjustment' THEN (receipt.result->>'user_id')::uuid END,
        a.reason,a.created_at FROM billing_control.audit a
      JOIN LATERAL (SELECT r.operation,r.result FROM public.preauth_receipts r
        WHERE r.operation_key=a.op_id AND r.operation=CASE a.action
          WHEN 'switches' THEN 'adminUpdateSwitches' WHEN 'quota_adjustment' THEN 'adminAdjustQuota' END
        AND (r.context_hash=a.actor_id::text OR EXISTS (SELECT FROM public.auth_sessions s
          WHERE s.owner_id=a.actor_id AND s.token_hash=r.context_hash))
        ORDER BY (r.context_hash=a.actor_id::text) DESC,r.created_at,r.context_hash LIMIT 1) receipt ON true
      WHERE a.action IN ('switches','quota_adjustment')
    ), page AS (
      SELECT * FROM records WHERE (anchor_time IS NULL OR created_at<anchor_time
        OR (created_at=anchor_time AND id>anchor_id))
        AND NOT (target_type='user' AND EXISTS (SELECT FROM public.deletion_tombstones t
          WHERE t.resource_type='account' AND t.resource_id=records.target_id))
      ORDER BY created_at DESC,id ASC LIMIT page_size+1
    )
    SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY created_at DESC,id ASC),'[]'::jsonb)
      INTO answer FROM page;
  ELSE
    RETURN jsonb_build_object('error','VALIDATION_FAILED');
  END IF;
  RETURN answer;
END $$;
ALTER FUNCTION public.classroom_web_admin_observe(text,text,integer,timestamptz,uuid)
  OWNER TO classroom_web_session_writer;
REVOKE CREATE ON SCHEMA public FROM classroom_web_session_writer;
REVOKE ALL ON FUNCTION public.classroom_web_admin_observe(text,text,integer,timestamptz,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_admin_observe(text,text,integer,timestamptz,uuid)
  TO classroom_web_runtime;
