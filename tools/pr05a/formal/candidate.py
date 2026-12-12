"""Reviewable overlays. Frozen migration and public OpenAPI files are read-only inputs."""

from pathlib import Path


def candidate_sql(root):
    source = (Path(root) / "web/backend/migrations/versions/0007_authentication.sql").read_text(encoding="utf-8")
    start = source.index("CREATE FUNCTION identity_api.issue_reauth(p jsonb)")
    stop = source.index("END $f$;", start) + len("END $f$;")
    function = source[start:stop].replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION", 1)
    marker = "  ELSE RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;"
    branch = """  ELSIF purpose IN('unlockCache','recoverCache') THEN
    SELECT make_interval(secs=>least(reauth_window_seconds,CASE WHEN s->>'role'='admin' THEN 300 ELSE 600 END))
      INTO risk_window FROM identity_control.cache_policy WHERE singleton AND enabled
      AND (purpose<>'recoverCache' OR history_enabled) FOR SHARE;
    IF risk_window IS NULL OR p->>'target_kind'<>'device' OR (p->>'target_id')::uuid<>(s->>'device_id')::uuid
      THEN RETURN jsonb_build_object('error','SERVICE_DISABLED');END IF;
"""
    if function.count(marker) != 1:
        raise ValueError("reviewed issue_reauth insertion point changed")
    function = function.replace(marker, branch + marker)
    return Path(__file__).with_name("cache_candidate.sql").read_text(encoding="utf-8") + "\n" + function
