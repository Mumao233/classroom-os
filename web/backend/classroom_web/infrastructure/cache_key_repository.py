"""Owner-scoped PostgreSQL cache keys and atomic cache lifecycle operations."""
from contextlib import contextmanager
import json

import sqlalchemy as sa

from ..domain.auth import AuthRejected
from ..domain.data import Gone, NotFound
from ..domain.identity import AuthorizationDenied


class PgCacheKeyRepository:
    FUNCTIONS = {
        "unlock": "classroom_web_authorize_cache_key",
        "recover": "classroom_web_cache_history_recover",
        "list": "classroom_web_cache_history_list",
        "resolve": "classroom_web_cache_history_resolve",
        "report": "classroom_web_cache_history_report",
    }

    def __init__(self, database):
        self.database = database

    def history_enabled(self):
        with self.database._runtime_connection() as connection:
            return connection.scalar(sa.text("SELECT public.classroom_web_cache_history_enabled()"))

    @contextmanager
    def transaction(self, principal):
        phase = "executing"
        try:
            with self.database.authorized_transaction(principal) as tx:
                yield tx
                phase = "committing"
        except AuthorizationDenied:
            raise AuthRejected() from None
        except NotFound:
            raise AuthRejected("NOT_FOUND", 404) from None
        except Gone:
            raise AuthRejected("GONE", 410) from None
        except sa.exc.DBAPIError as error:
            state = getattr(error.orig, "sqlstate", None)
            if phase == "committing" and (error.connection_invalidated or state is None or state.startswith("08")):
                raise AuthRejected("RESULT_UNKNOWN", 503) from None
            raise AuthRejected("STORAGE_UNAVAILABLE", 503) from None
        except sa.exc.TimeoutError:
            raise AuthRejected("RATE_LIMITED", 429) from None

    @classmethod
    def call(cls, connection, operation, principal, parameters):
        payload = dict(parameters, owner_id=str(principal.user_id), session_id=str(principal.session_id),
                       device_id=str(principal.device_id), security_epoch=principal.security_epoch,
                       role=principal.role)
        result = connection.scalar(sa.text(
            f"SELECT public.{cls.FUNCTIONS[operation]}(CAST(:payload AS jsonb))"),
            {"payload": json.dumps(payload, separators=(",", ":"))})
        if result is None:
            raise AuthRejected()
        if "error" in result:
            code = result["error"]
            statuses = {"SERVICE_DISABLED": 503, "REAUTH_REQUIRED": 403, "FORBIDDEN": 403,
                        "NOT_FOUND": 404, "GONE": 410, "IDEMPOTENCY_MISMATCH": 409}
            if code not in statuses:
                raise AuthRejected("STORAGE_UNAVAILABLE", 503)
            raise AuthRejected(code, statuses[code])
        return result

    @staticmethod
    def current(connection, metadata):
        return connection.execute(sa.text("""
            SELECT * FROM public.cache_keys WHERE owner_id=:owner_id AND device_id=:device_id
              AND purpose=:purpose AND class_session_id IS NOT DISTINCT FROM CAST(:class_session_id AS uuid)
              AND capture_epoch_id IS NOT DISTINCT FROM CAST(:capture_epoch_id AS uuid)
              AND key_version=:key_version FOR UPDATE
        """), metadata).mappings().one_or_none()

    def get_or_create(self, connection, metadata, crypto, *, allow_create=True):
        existing = self.current(connection, metadata)
        if existing is not None:
            return existing
        if not allow_create:
            raise AuthRejected("NOT_FOUND", 404)
        values = {**metadata, **crypto.create(metadata)}
        connection.execute(sa.text("""
            INSERT INTO public.cache_keys(id,owner_id,device_id,purpose,class_session_id,capture_epoch_id,
                key_version,wrapped_dek,kek_version)
            VALUES(:id,:owner_id,:device_id,:purpose,:class_session_id,:capture_epoch_id,:key_version,:wrapped_dek,:kek_version)
            ON CONFLICT DO NOTHING
        """), values)
        return self.current(connection, metadata)

    @staticmethod
    def historical(connection, owner, key_id):
        # The definer already holds this row lock. Read the envelope only after its proof succeeded.
        row = connection.execute(sa.text("""
            SELECT * FROM public.cache_keys WHERE id=:key AND owner_id=:owner FOR UPDATE
        """), {"owner": owner, "key": key_id}).mappings().one_or_none()
        if row is None:
            raise AuthRejected("NOT_FOUND", 404)
        return row
