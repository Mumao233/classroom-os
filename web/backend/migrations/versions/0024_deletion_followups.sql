-- INT fix C1 and A1 (Astra-reviewed design in docs/web-alpha/int-fix/DESIGN.md).

-- C1. Stating a ledger witness closes the deletion gate in the same commit. A verifier that
-- closed the gate before the statement, and so may have read the previous witness, can no
-- longer open it: only a closure taken after the statement can.
CREATE OR REPLACE FUNCTION public.classroom_web_state_ledger_witness(stated bigint, stated_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $gate$
BEGIN
    INSERT INTO pr11c_feedback.deletion_witness(generation,entry_hash) VALUES (stated,stated_hash)
    ON CONFLICT (single) DO UPDATE SET generation=excluded.generation,entry_hash=excluded.entry_hash,stated_at=excluded.stated_at;
    PERFORM public.classroom_web_close_deletion_gate();
END
$gate$;

-- A1. The classrooms outside a course or semester, bound to its material, that a deletion
-- closed when it was first accepted. Written once, in the transaction that revokes access,
-- and never changed: retries, recovery and other devices all see this list. A course or
-- semester request without a row was accepted before the list was kept and cannot prove
-- it; an empty array is a confirmed empty list. Not a physical erasure list.
CREATE TABLE public.deletion_moved_snapshots (
    owner_id uuid NOT NULL,
    request_id uuid NOT NULL,
    class_session_ids uuid[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    CONSTRAINT pk_deletion_moved_snapshots PRIMARY KEY (owner_id, request_id),
    CONSTRAINT fk_deletion_moved_snapshots_request FOREIGN KEY (owner_id, request_id)
        REFERENCES public.deletion_requests (owner_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_deletion_moved_snapshots_ids CHECK (cardinality(class_session_ids) <= 5000
        AND (cardinality(class_session_ids) = 0 OR array_ndims(class_session_ids) = 1)
        AND array_position(class_session_ids, NULL) IS NULL)
);
REVOKE ALL ON TABLE public.deletion_moved_snapshots FROM PUBLIC;
ALTER TABLE public.deletion_moved_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deletion_moved_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON public.deletion_moved_snapshots TO classroom_web_runtime
    USING (owner_id = nullif(current_setting('app.owner_id', true), '')::uuid AND public.classroom_web_owner_active())
    WITH CHECK (owner_id = nullif(current_setting('app.owner_id', true), '')::uuid AND public.classroom_web_owner_active());
-- Insert and read only: the first list is immutable.
GRANT SELECT, INSERT ON TABLE public.deletion_moved_snapshots TO classroom_web_runtime;
