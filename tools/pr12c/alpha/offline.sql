-- Dedicated beta only, inside the admitted release transaction. "upgrade"
-- and "rollback" preserve the original trusted-device transition. The two
-- history modes only change recovery, never the KEK or trust privileges.
DO $offline$
DECLARE mode text := coalesce(nullif(current_setting('classroom.offline', true), ''), 'upgrade');
BEGIN
  IF mode IN ('history', 'history-rollback') THEN
    IF public.classroom_web_deletion_admission() IS NULL OR
       NOT EXISTS (SELECT FROM public.capture_policy WHERE id AND NOT enabled) OR
       EXISTS (SELECT FROM public.capture_epochs) OR
       NOT has_function_privilege('classroom_text_session','identity_api.trust_current_device(jsonb)','EXECUTE')
    THEN RAISE EXCEPTION 'unexpected history prerequisites'; END IF;
    ALTER TABLE identity_control.cache_policy DROP CONSTRAINT text_only_cache_policy;
    UPDATE identity_control.cache_policy SET history_enabled=(mode='history')
      WHERE singleton AND enabled AND history_enabled=(mode='history-rollback')
        AND policy_revision='tbd03-20261209' AND unlock_window_seconds=1800 AND reauth_window_seconds=120;
    IF NOT FOUND THEN RAISE EXCEPTION 'unexpected draft history policy'; END IF;
    IF mode='history' THEN
      -- This also fences report/resolve, whose contract carries only a key ID.
      ALTER TABLE public.cache_keys ADD CONSTRAINT alpha_cache_no_audio
          CHECK (purpose IN ('draft','learning') AND class_session_id IS NULL AND capture_epoch_id IS NULL);
      ALTER TABLE identity_control.cache_policy ADD CONSTRAINT text_only_cache_policy CHECK (
          enabled AND history_enabled AND policy_revision IS NOT DISTINCT FROM 'tbd03-20261209'
          AND unlock_window_seconds IS NOT DISTINCT FROM 1800 AND reauth_window_seconds IS NOT DISTINCT FROM 120);
    ELSE
      ALTER TABLE public.cache_keys DROP CONSTRAINT alpha_cache_no_audio;
      ALTER TABLE identity_control.cache_policy ADD CONSTRAINT text_only_cache_policy CHECK (
          enabled AND NOT history_enabled AND policy_revision IS NOT DISTINCT FROM 'tbd03-20261209'
          AND unlock_window_seconds IS NOT DISTINCT FROM 1800 AND reauth_window_seconds IS NOT DISTINCT FROM 120);
    END IF;
  ELSIF mode='rollback' THEN
    ALTER TABLE identity_control.cache_policy DROP CONSTRAINT text_only_cache_policy;
    UPDATE identity_control.cache_policy SET enabled=false, policy_revision=NULL,
        unlock_window_seconds=1800, reauth_window_seconds=NULL WHERE singleton AND NOT history_enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'unexpected cache policy'; END IF;
    ALTER TABLE identity_control.cache_policy ADD CONSTRAINT text_only_cache_policy
        CHECK (NOT enabled AND NOT history_enabled);
    REVOKE EXECUTE ON FUNCTION identity_api.trust_current_device(jsonb) FROM "classroom_text_session";
  ELSIF mode='upgrade' THEN
    ALTER TABLE identity_control.cache_policy DROP CONSTRAINT text_only_cache_policy;
    UPDATE identity_control.cache_policy SET enabled=true, policy_revision='tbd03-20261209',
        unlock_window_seconds=1800, reauth_window_seconds=120 WHERE singleton AND NOT history_enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'unexpected cache policy'; END IF;
    ALTER TABLE identity_control.cache_policy ADD CONSTRAINT text_only_cache_policy CHECK (
        enabled AND NOT history_enabled AND policy_revision IS NOT DISTINCT FROM 'tbd03-20261209'
        AND unlock_window_seconds IS NOT DISTINCT FROM 1800 AND reauth_window_seconds IS NOT DISTINCT FROM 120);
    GRANT EXECUTE ON FUNCTION identity_api.trust_current_device(jsonb) TO "classroom_text_session";
  ELSE
    RAISE EXCEPTION 'unknown offline transition';
  END IF;
END
$offline$;
