-- Reuse the restart- and restore-sensitive proof from 0019. A closed row has
-- InvalidOid (0), so it can never satisfy the existing feedback row policy.
-- Its full transaction ID fences the verifier against a more recent closure.
SELECT public.classroom_web_feedback_admit(false);
REVOKE EXECUTE ON FUNCTION public.classroom_web_feedback_admit(boolean)
    FROM classroom_web_deletion_worker, classroom_web_restore_operator;

CREATE FUNCTION public.classroom_web_close_deletion_gate() RETURNS xid8
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
BEGIN
    PERFORM public.classroom_web_feedback_admit(false);
    INSERT INTO pr11c_feedback.deletion_admission(database_oid,gate_relation_oid,server_started_at,admitted_xid)
        SELECT oid,0,pg_postmaster_start_time(),pg_current_xact_id() FROM pg_database WHERE datname=current_database();
    RETURN pg_current_xact_id();
END
$gate$;

CREATE FUNCTION public.classroom_web_open_deletion_gate(verification xid8) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
BEGIN
    LOCK TABLE pr11c_feedback.deletion_admission IN SHARE ROW EXCLUSIVE MODE;
    IF current_setting('transaction_isolation') <> 'read committed' OR pg_is_in_recovery() OR NOT EXISTS (
        SELECT FROM pr11c_feedback.deletion_admission a JOIN pg_database d ON d.oid=a.database_oid
        WHERE d.datname=current_database() AND a.gate_relation_oid=0 AND a.server_started_at=pg_postmaster_start_time()
          AND a.admitted_xid=verification AND a.xmin=a.admitted_xid::xid) THEN
        RETURN false;
    END IF;
    PERFORM public.classroom_web_feedback_admit(true);
    RETURN true;
END
$gate$;

CREATE FUNCTION public.classroom_web_deletion_admitted() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
    SELECT current_setting('transaction_isolation')='read committed' AND NOT pg_is_in_recovery()
      AND EXISTS (SELECT FROM pr11c_feedback.deletion_admission a JOIN pg_database d ON d.oid=a.database_oid
          WHERE d.datname=current_database() AND a.gate_relation_oid='pr11c_feedback.deletion_admission'::regclass::oid
            AND a.server_started_at=pg_postmaster_start_time() AND a.xmin=a.admitted_xid::xid)
$gate$;

ALTER FUNCTION public.classroom_web_close_deletion_gate() OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_open_deletion_gate(xid8) OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_deletion_admitted() OWNER TO classroom_web_eraser;
REVOKE ALL ON FUNCTION public.classroom_web_close_deletion_gate(),
    public.classroom_web_open_deletion_gate(xid8),public.classroom_web_deletion_admitted() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_close_deletion_gate()
    TO classroom_web_restore_operator,classroom_web_deletion_worker;
GRANT EXECUTE ON FUNCTION public.classroom_web_open_deletion_gate(xid8),public.classroom_web_deletion_admitted()
    TO classroom_web_deletion_worker;
