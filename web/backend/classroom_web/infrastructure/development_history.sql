-- PR-12b, dedicated paused ledger only. Install once after PR-11a and
-- development_budget.sql. The one external aggregate is not a per-request
-- receipt. A receipt import or reopening requires separate reconciliation.
SET LOCAL row_security=off;
LOCK TABLE billing_control.development_budget, billing_control.exposures,
    billing_control.switches, public.quota_reservations, public.billing_permits
    IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT FROM billing_control.development_budget WHERE singleton AND risk_microyuan=0
                 AND approval_sha256 IS NULL AND active_until IS NULL)
      OR EXISTS (SELECT FROM public.quota_reservations) OR EXISTS (SELECT FROM billing_control.exposures)
      OR EXISTS (SELECT FROM public.users) OR EXISTS (SELECT FROM public.tasks)
      OR NOT EXISTS (SELECT FROM billing_control.switches WHERE singleton AND flags =
        '{"billing":false,"registration":false,"new_capture":false,"asr_streaming":false,
          "asr_filetrans":false,"ai_interaction":false,"ai_summary":false}'::jsonb) THEN
    RAISE EXCEPTION 'dedicated history requires an unused closed ledger';
  END IF;
END $guard$;
SET LOCAL row_security=on;

-- Independent of application switches and executor state. A later operator
-- cannot turn on an approval, reserve a task, or bypass the reservation gate
-- by acquiring a permit directly. No service role is a table owner.
ALTER TABLE billing_control.development_budget ADD CONSTRAINT history_no_approval
  CHECK (approval_sha256 IS NULL AND active_until IS NULL);
ALTER TABLE billing_control.switches ADD CONSTRAINT history_no_switch
  CHECK (flags='{"billing":false,"registration":false,"new_capture":false,"asr_streaming":false,
          "asr_filetrans":false,"ai_interaction":false,"ai_summary":false}'::jsonb);
ALTER TABLE public.quota_reservations ADD CONSTRAINT history_no_charges CHECK (false);
ALTER TABLE public.billing_permits ADD CONSTRAINT history_no_permit CHECK (false);
ALTER TABLE public.tasks ADD CONSTRAINT history_no_tasks CHECK (false);
ALTER TABLE public.users ADD CONSTRAINT history_no_users CHECK (false);
UPDATE public.identity_capacity SET registration_enabled=false WHERE id=1;
ALTER TABLE public.identity_capacity ADD CONSTRAINT history_no_registration CHECK (NOT registration_enabled);
REVOKE UPDATE(risk_microyuan) ON billing_control.development_budget FROM classroom_billing_control;

CREATE TABLE billing_control.development_history (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  installation uuid NOT NULL,
  source_sha256 text NOT NULL UNIQUE CHECK(source_sha256~'^[0-9a-f]{64}$' AND source_sha256<>repeat('0',64)),
  requests bigint NOT NULL CHECK(requests>0),
  input_tokens bigint NOT NULL CHECK(input_tokens>=0),
  output_tokens bigint NOT NULL CHECK(output_tokens>=0),
  estimated_microyuan bigint NOT NULL CHECK(estimated_microyuan>0 AND
    estimated_microyuan=ceil(input_tokens::numeric*6+output_tokens::numeric*4.5)),
  net_microyuan bigint NOT NULL CHECK(net_microyuan=0),
  -- The unknown cross-provider remainder has no confirmed finite bound.
  -- Missing evidence is never represented as a zero balance.
  unresolved_microyuan numeric CHECK(unresolved_microyuan IS NULL),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON billing_control.development_history FROM PUBLIC;

CREATE FUNCTION billing_api.check_development_history(
    expected_installation uuid, source text, calls bigint, inputs bigint, outputs bigint,
    estimate bigint, paid bigint) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $record$
DECLARE prior billing_control.development_history%ROWTYPE;
        observed numeric;
BEGIN
  IF expected_installation IS DISTINCT FROM billing_api.installation_id() THEN
    RAISE EXCEPTION 'wrong ledger installation';
  END IF;
  SELECT risk_microyuan INTO STRICT observed FROM billing_control.development_budget
    WHERE singleton AND active_until IS NULL AND approval_sha256 IS NULL FOR UPDATE;
  SELECT * INTO prior FROM billing_control.development_history WHERE singleton;
  IF FOUND THEN
    IF (prior.installation,prior.source_sha256,prior.requests,prior.input_tokens,prior.output_tokens,
        prior.estimated_microyuan,prior.net_microyuan,prior.unresolved_microyuan,observed)
       IS DISTINCT FROM (expected_installation,source,calls,inputs,outputs,estimate,paid,NULL::numeric,estimate::numeric)
    THEN RAISE EXCEPTION 'history conflict'; END IF;
    RETURN false;
  END IF;
  IF observed<>0 THEN RAISE EXCEPTION 'pre-existing risk requires reconciliation'; END IF;
  UPDATE billing_control.development_budget SET risk_microyuan=risk_microyuan+estimate WHERE singleton;
  INSERT INTO billing_control.development_history
    (installation,source_sha256,requests,input_tokens,output_tokens,estimated_microyuan,net_microyuan)
    VALUES(expected_installation,source,calls,inputs,outputs,estimate,paid);
  RETURN true;
END $record$;
REVOKE ALL ON FUNCTION billing_api.check_development_history(uuid,text,bigint,bigint,bigint,bigint,bigint)
  FROM PUBLIC;

CREATE FUNCTION billing_api.protect_development_history() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $lock$
BEGIN
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='development_budget'
     AND NOT EXISTS (SELECT FROM billing_control.development_history) THEN RETURN NULL; END IF;
  RAISE EXCEPTION 'development history is frozen';
END $lock$;
REVOKE ALL ON FUNCTION billing_api.protect_development_history() FROM PUBLIC;
CREATE TRIGGER frozen_history BEFORE UPDATE OR DELETE OR TRUNCATE ON billing_control.development_history
  FOR EACH STATEMENT EXECUTE FUNCTION billing_api.protect_development_history();
CREATE TRIGGER frozen_budget BEFORE UPDATE OR DELETE OR TRUNCATE ON billing_control.development_budget
  FOR EACH STATEMENT EXECUTE FUNCTION billing_api.protect_development_history();

-- A single read-only projection, without request IDs, application identities
-- or direct access to billing_control. No permission to dispatch is implied.
CREATE VIEW billing_api.development_history WITH (security_barrier=true) AS
SELECT h.installation, h.source_sha256, h.requests, h.input_tokens, h.output_tokens,
       h.estimated_microyuan, h.net_microyuan, h.recorded_at, h.unresolved_microyuan,
       d.total_microyuan, d.pause_microyuan, d.risk_microyuan AS observed_floor_microyuan,
       NULL::numeric AS available_microyuan, false AS coverage_complete,
       d.approval_sha256 IS NOT NULL OR d.active_until IS NOT NULL AS approval_present,
       s.flags->'billing'='true'::jsonb AS billing_enabled
FROM billing_control.development_history h
JOIN billing_control.development_budget d USING(singleton)
JOIN billing_control.switches s USING(singleton);
REVOKE ALL ON billing_api.development_history FROM PUBLIC;
