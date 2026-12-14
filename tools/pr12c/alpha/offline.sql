-- Dedicated beta only. Run inside the release transaction after verifying
-- admission. Keep the same validated guard slot on upgrade and rollback.
DO $offline$
BEGIN
  IF current_setting('classroom.offline', true) = 'rollback' THEN
    ALTER TABLE identity_control.cache_policy DROP CONSTRAINT text_only_cache_policy;
    UPDATE identity_control.cache_policy SET enabled=false, policy_revision=NULL,
        unlock_window_seconds=1800, reauth_window_seconds=NULL WHERE singleton AND NOT history_enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'unexpected cache policy'; END IF;
    ALTER TABLE identity_control.cache_policy ADD CONSTRAINT text_only_cache_policy
        CHECK (NOT enabled AND NOT history_enabled);
    REVOKE EXECUTE ON FUNCTION identity_api.trust_current_device(jsonb) FROM "classroom_text_session";
  ELSE
    ALTER TABLE identity_control.cache_policy DROP CONSTRAINT text_only_cache_policy;
    UPDATE identity_control.cache_policy SET enabled=true, policy_revision='tbd03-20261209',
        unlock_window_seconds=1800, reauth_window_seconds=120 WHERE singleton AND NOT history_enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'unexpected cache policy'; END IF;
    ALTER TABLE identity_control.cache_policy ADD CONSTRAINT text_only_cache_policy CHECK (
        enabled AND NOT history_enabled AND policy_revision IS NOT DISTINCT FROM 'tbd03-20261209'
        AND unlock_window_seconds IS NOT DISTINCT FROM 1800 AND reauth_window_seconds IS NOT DISTINCT FROM 120);
    GRANT EXECUTE ON FUNCTION identity_api.trust_current_device(jsonb) TO "classroom_text_session";
  END IF;
END
$offline$;
