-- PR-12b. Apply once in a single transaction after the PR-11a assets in
-- the dedicated validation database. Never bootstrap over a paid ledger.
SET LOCAL row_security = off;
LOCK TABLE public.quota_reservations IN SHARE ROW EXCLUSIVE MODE;
DO $install$
BEGIN
  IF EXISTS (
    SELECT FROM public.quota_reservations r
    JOIN public.price_catalog p ON p.id = r.price_id WHERE NOT p.synthetic
  ) THEN
    RAISE EXCEPTION 'existing paid validation history requires reconciliation';
  END IF;
END $install$;
SET LOCAL row_security = on;

-- No application login can change limits or activate this row. The digest
-- identifies a separately approved run. Each reservation retains its binding.
CREATE TABLE billing_control.development_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  total_microyuan bigint NOT NULL,
  pause_microyuan bigint NOT NULL CHECK (pause_microyuan > 0 AND pause_microyuan < total_microyuan),
  risk_microyuan numeric NOT NULL DEFAULT 0 CHECK (risk_microyuan >= 0),
  approval_sha256 text CHECK (approval_sha256 ~ '^[0-9a-f]{64}$'),
  active_until timestamptz CHECK (isfinite(active_until)),
  CHECK ((approval_sha256 IS NULL) = (active_until IS NULL))
);
INSERT INTO billing_control.development_budget (total_microyuan, pause_microyuan)
  VALUES (100000000, 80000000);
REVOKE ALL ON billing_control.development_budget FROM PUBLIC;
GRANT SELECT, UPDATE (risk_microyuan) ON billing_control.development_budget TO classroom_billing_control;
ALTER TABLE billing_control.exposures ADD COLUMN development_approval_sha256 text;

-- A partial receipt may already exceed one frozen meter while other meters
-- are missing. Preserve each observed high-water mark and the other bounds
-- until the complete final measurement. Never turn an estimate into a bill.
CREATE FUNCTION billing_api.development_unknown_floor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
DECLARE
  r public.quota_reservations%ROWTYPE;
  estimate numeric;
BEGIN
  SELECT * INTO STRICT r FROM public.quota_reservations WHERE id = NEW.reservation_id;
  IF r.state <> 'unknown' THEN RETURN NEW; END IF;
  WITH observed AS (
    SELECT q.key, max(q.value::numeric) AS units
      FROM public.usage_receipts u
      CROSS JOIN LATERAL jsonb_each_text(u.quantities) q
      WHERE u.owner_id = r.owner_id AND u.reservation_id = r.id
      GROUP BY q.key
  )
  SELECT greatest(p.minimum_microyuan, sum(div(
      greatest((r.maximum_units ->> meter.key)::numeric, seen.units)
        * (meter.value ->> 'microyuan')::numeric + (meter.value ->> 'units')::numeric - 1,
      (meter.value ->> 'units')::numeric)))
    INTO STRICT estimate
    FROM public.price_catalog p
    CROSS JOIN LATERAL jsonb_each(p.rates) meter
    LEFT JOIN observed seen ON seen.key = meter.key
    WHERE p.id = r.price_id
    GROUP BY p.minimum_microyuan;
  -- Only the exposure projection is bigint. Keep the original receipts.
  NEW.unknown := greatest(NEW.unknown, least(estimate, 9223372036854775807::numeric) - NEW.settled);
  RETURN NEW;
END $body$;
ALTER FUNCTION billing_api.development_unknown_floor() OWNER TO classroom_billing_control;
REVOKE ALL ON FUNCTION billing_api.development_unknown_floor() FROM PUBLIC;
CREATE TRIGGER development_unknown_floor BEFORE UPDATE OF held, unknown, settled
  ON billing_control.exposures FOR EACH ROW WHEN (OLD.development_approval_sha256 IS NOT NULL)
  EXECUTE FUNCTION billing_api.development_unknown_floor();

-- The PR-11a upsert computes disjoint held, unknown and settled amounts.
-- AFTER sees only the operation actually performed by ON CONFLICT. A single
-- locked row accounts for all owners, pools and calendar periods.
CREATE FUNCTION billing_api.track_development_risk() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
DECLARE
  delta numeric := NEW.held::numeric + NEW.unknown + NEW.settled;
  approval text;
  price record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.development_approval_sha256 IS NULL THEN RETURN NULL; END IF;
    delta := delta - OLD.held - OLD.unknown - OLD.settled;
    IF delta <> 0 THEN
      -- Even an overrun after revocation must be recorded in full.
      UPDATE billing_control.development_budget SET risk_microyuan = risk_microyuan + delta
        WHERE singleton;
      IF NOT FOUND THEN RAISE EXCEPTION 'missing development budget'; END IF;
    END IF;
    RETURN NULL;
  END IF;

  SELECT p.synthetic, p.verified_at, p.effective_at, r.state INTO STRICT price
    FROM public.quota_reservations r JOIN public.price_catalog p ON p.id = r.price_id
    WHERE r.id = NEW.reservation_id;
  IF price.synthetic THEN RETURN NULL; END IF;
  IF price.verified_at IS NULL OR price.verified_at > clock_timestamp()
      OR price.effective_at > clock_timestamp() OR price.state <> 'reserved' OR NEW.held <= 0 THEN
    RAISE EXCEPTION 'verified price and positive development hold required';
  END IF;
  UPDATE billing_control.development_budget SET risk_microyuan = risk_microyuan + delta
    WHERE singleton AND active_until > clock_timestamp()
      AND risk_microyuan + delta <= pause_microyuan
    RETURNING approval_sha256 INTO approval;
  IF NOT FOUND THEN RAISE EXCEPTION 'development admission paused'; END IF;
  UPDATE billing_control.exposures SET development_approval_sha256 = approval
    WHERE reservation_id = NEW.reservation_id;
  RETURN NULL;
END $body$;
ALTER FUNCTION billing_api.track_development_risk() OWNER TO classroom_billing_control;
REVOKE ALL ON FUNCTION billing_api.track_development_risk() FROM PUBLIC;
CREATE TRIGGER development_risk AFTER INSERT OR UPDATE OF held, unknown, settled
  ON billing_control.exposures FOR EACH ROW EXECUTE FUNCTION billing_api.track_development_risk();

-- Called in the same transaction as reserve, submitting or a frame permit.
-- A full but valid hold may run. No new hold can cross the pause limit.
CREATE FUNCTION billing_api.development_authorized_until(target uuid, expected_sha256 text) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
DECLARE policy billing_control.development_budget%ROWTYPE;
BEGIN
  SELECT * INTO STRICT policy FROM billing_control.development_budget WHERE singleton FOR SHARE;
  -- A stale executor cannot borrow the next run's approval for a new hold.
  -- Aborting here also rolls back the current transaction's new reservation.
  IF policy.active_until IS NULL OR policy.active_until <= clock_timestamp()
    OR policy.approval_sha256 IS DISTINCT FROM expected_sha256
    OR policy.risk_microyuan > policy.pause_microyuan
    OR NOT EXISTS (
      SELECT FROM billing_control.exposures e
      JOIN public.quota_reservations r ON r.id = e.reservation_id
      WHERE e.reservation_id = target AND e.development_approval_sha256 = expected_sha256
        AND r.state IN ('reserved', 'submitted') AND r.reserved_microyuan > 0
    ) THEN
    RAISE EXCEPTION 'development charge paused';
  END IF;
  RETURN policy.active_until;
END $body$;
ALTER FUNCTION billing_api.development_authorized_until(uuid,text) OWNER TO classroom_billing_control;
REVOKE ALL ON FUNCTION billing_api.development_authorized_until(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_api.development_authorized_until(uuid,text) TO classroom_web_runtime;
