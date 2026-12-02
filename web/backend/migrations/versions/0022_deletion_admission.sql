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

-- The public metadata names the schema that is really installed. The migration table itself stays private.
CREATE FUNCTION public.classroom_web_schema_revision() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $revision$
    SELECT version_num::text FROM public.alembic_version
$revision$;
REVOKE ALL ON FUNCTION public.classroom_web_schema_revision() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_schema_revision() TO classroom_web_runtime;

-- Names the verification that is open now, NULL when none is. Every reopening has another
-- name, so a reply prepared before a closure can be told apart from one prepared after it.
CREATE FUNCTION public.classroom_web_deletion_admission() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
    SELECT a.admitted_xid::text FROM pr11c_feedback.deletion_admission a JOIN pg_database d ON d.oid=a.database_oid
     WHERE current_setting('transaction_isolation')='read committed' AND NOT pg_is_in_recovery()
       AND d.datname=current_database() AND a.gate_relation_oid='pr11c_feedback.deletion_admission'::regclass::oid
       AND a.server_started_at=pg_postmaster_start_time() AND a.xmin=a.admitted_xid::xid
$gate$;

-- The ledger head an operator last stated from outside the ledger store. It is logged, unlike
-- the admission itself: a ledger found behind its witness must stay refused after a restart.
CREATE TABLE pr11c_feedback.deletion_witness (
    single boolean PRIMARY KEY DEFAULT true CHECK (single),
    generation bigint NOT NULL CHECK (generation >= 0),
    entry_hash text NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
    stated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT, INSERT, UPDATE ON pr11c_feedback.deletion_witness TO classroom_web_eraser;

CREATE FUNCTION public.classroom_web_state_ledger_witness(stated bigint, stated_hash text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
    INSERT INTO pr11c_feedback.deletion_witness(generation,entry_hash) VALUES (stated,stated_hash)
    ON CONFLICT (single) DO UPDATE SET generation=excluded.generation,entry_hash=excluded.entry_hash,stated_at=excluded.stated_at
$gate$;

CREATE FUNCTION public.classroom_web_ledger_witness() RETURNS TABLE(generation bigint, entry_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
    SELECT w.generation,w.entry_hash FROM pr11c_feedback.deletion_witness w
$gate$;

ALTER FUNCTION public.classroom_web_close_deletion_gate() OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_open_deletion_gate(xid8) OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_deletion_admission() OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_state_ledger_witness(bigint,text) OWNER TO classroom_web_eraser;
ALTER FUNCTION public.classroom_web_ledger_witness() OWNER TO classroom_web_eraser;
REVOKE ALL ON FUNCTION public.classroom_web_close_deletion_gate(),
    public.classroom_web_open_deletion_gate(xid8),public.classroom_web_deletion_admission(),
    public.classroom_web_state_ledger_witness(bigint,text),public.classroom_web_ledger_witness() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classroom_web_close_deletion_gate()
    TO classroom_web_restore_operator,classroom_web_deletion_worker;
GRANT EXECUTE ON FUNCTION public.classroom_web_open_deletion_gate(xid8),public.classroom_web_deletion_admission(),
    public.classroom_web_state_ledger_witness(bigint,text),public.classroom_web_ledger_witness()
    TO classroom_web_deletion_worker;
