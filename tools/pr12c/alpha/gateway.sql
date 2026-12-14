-- Dedicated database on an existing closed beta cluster. No membership in
-- the runtime role or any application write grant. Login is sealed separately.
CREATE ROLE classroom_text_gateway NOLOGIN NOINHERIT CONNECTION LIMIT 2;
ALTER ROLE classroom_text_gateway SET log_parameter_max_length=0;
ALTER ROLE classroom_text_gateway SET log_parameter_max_length_on_error=0;
GRANT CONNECT ON DATABASE classroom_text TO classroom_text_gateway;
GRANT USAGE ON SCHEMA billing_api TO classroom_text_gateway;
GRANT EXECUTE ON FUNCTION billing_api.installation_id(), billing_api.read_admin(jsonb)
    TO classroom_text_gateway;
