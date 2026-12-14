-- Both callers lock identity_capacity first. The restricted registration login
-- gets only a count, never access to TOTP credentials or the control audit.
-- No inferred exemption for pre-existing admins, no rewrite of activated_count.
GRANT CREATE ON SCHEMA identity_api TO classroom_web_session_writer;
CREATE FUNCTION identity_api.admission_used(stage integer) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $f$
  SELECT count(*) FILTER (WHERE state='active' AND deleted_at IS NULL)
    - CASE WHEN stage=10 AND count(*) FILTER (WHERE role='admin')=1 AND EXISTS (
        SELECT FROM public.users u
        JOIN identity_control.identity_control_audit a
          ON a.action='bootstrap_admin' AND a.actor_id=u.id AND a.subject_id=u.id AND a.target_id=u.id
        JOIN public.mfa_credentials f ON f.owner_id=u.id AND f.state='active'
        WHERE u.role='admin' AND u.state='active' AND u.deleted_at IS NULL
          AND u.email_verified_at IS NOT NULL AND u.normalized_email IS NOT NULL
          AND u.password_hash LIKE '$argon2id$%'
          AND f.confirmed_at IS NOT NULL AND f.revoked_at IS NULL AND f.last_accepted_step>=0
          AND a.created_at>=u.created_at AND a.created_at<=statement_timestamp()
          AND NOT EXISTS (SELECT FROM public.users other
                          WHERE other.id<>u.id AND other.created_at<=a.created_at)
      ) THEN 1 ELSE 0 END
  FROM public.users
$f$;
ALTER FUNCTION identity_api.admission_used(integer) OWNER TO classroom_web_session_writer;
REVOKE CREATE ON SCHEMA identity_api FROM classroom_web_session_writer;
REVOKE ALL ON FUNCTION identity_api.admission_used(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity_api.admission_used(integer) TO classroom_web_identity;
