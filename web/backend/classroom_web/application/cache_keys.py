"""Cache key issuance and explicit read-only recovery of a previous device's key."""
from datetime import datetime
from uuid import UUID, uuid4

import sqlalchemy as sa

from ..domain.auth import AuthRejected, AuthReply
from ..infrastructure.page_cursor import PageCursor

SCOPES = {"learning": "learning", "drafts": "draft", "recording_recovery": "recording"}


def canonical_uuid(value):
    try:
        result = UUID(value)
        if result.version != 4 or str(result) != value:
            raise ValueError()
        return result
    except (ValueError, TypeError, AttributeError):
        raise AuthRejected("VALIDATION_FAILED", 422) from None


class CacheKeyService:
    def __init__(self, *, auth, repository, crypto, enabled=False, allow_recovery=False,
                 recording_authorizer=None):
        self.auth = auth
        self.repository = repository
        self.crypto = crypto
        self.enabled = enabled
        self.allow_recovery = allow_recovery
        self.recording_authorizer = recording_authorizer

    @property
    def recovery_enabled(self):
        return self.enabled and self.allow_recovery

    def recovery_available(self):
        return self.recovery_enabled and self.repository.history_enabled()

    def _principal(self, context, *, write, recovery):
        if not self.enabled or (recovery and not self.recovery_enabled):
            raise AuthRejected("SERVICE_DISABLED", 503)
        if write:
            self.auth.require_csrf(context, "session")
        return self.auth.principal(context)

    def list_recoverable(self, context, *, cursor=None, limit=50):
        principal = self._principal(context, write=False, recovery=True)
        if type(limit) is not int or not 1 <= limit <= 100:
            raise AuthRejected("VALIDATION_FAILED", 422)
        with self.repository.transaction(principal) as tx:
            page = PageCursor(tx)
            scope = "listRecoverableCacheKeys"
            params = {"limit": limit}
            if cursor is not None:
                deadline, key_id = page.decode(cursor, scope)
                params.update(after_deadline=deadline, after_id=key_id)
            items = self.repository.call(tx.connection, "list", principal, params)["items"]
            next_cursor = None
            if len(items) > limit:
                items = items[:limit]
                next_cursor = page.encode(scope, items[-1]["destroy_at"], items[-1]["key_id"])
        return AuthReply(dict(items=items, next_cursor=next_cursor))

    def report(self, context, body, operation_key):
        principal = self._principal(context, write=True, recovery=True)
        if canonical_uuid(body["device_id"]) != principal.device_id:
            raise AuthRejected("NOT_FOUND", 404)
        if type(body["pending_items"]) is not int or not 0 <= body["pending_items"] <= 100000:
            raise AuthRejected("VALIDATION_FAILED", 422)
        canonical_uuid(body["key_id"])
        canonical_uuid(operation_key)
        with self.repository.transaction(principal) as tx:
            result = self.repository.call(tx.connection, "report", principal, dict(body, operation_key=operation_key))
        return AuthReply(result)

    def resolve(self, context, key_id, body, operation_key):
        principal = self._principal(context, write=True, recovery=True)
        canonical_uuid(key_id)
        canonical_uuid(operation_key)
        if body["resolution_confirmed"] is not True or body["outcome"] not in ("synced", "exported", "abandoned"):
            raise AuthRejected("VALIDATION_FAILED", 422)
        with self.repository.transaction(principal) as tx:
            result = self.repository.call(tx.connection, "resolve", principal,
                                          dict(body, key_id=key_id, operation_key=operation_key))
        return AuthReply(result)

    def release(self, context, body, operation_key, *, recovery=False):
        principal = self._principal(context, write=True, recovery=recovery)
        required = {"device_id", "key_epoch", "scope", "class_session_id"}
        recording = isinstance(body, dict) and body.get("scope") == "recording_recovery"
        if recording:
            required.add("capture_epoch_id")
        if recovery:
            required.update(("key_id", "source_device_id", "recovery_confirmed"))
        if not isinstance(body, dict) or set(body) != required:
            raise AuthRejected("VALIDATION_FAILED", 422)
        if canonical_uuid(body["device_id"]) != principal.device_id:
            if recovery:
                raise AuthRejected("NOT_FOUND", 404)
            raise AuthRejected("FORBIDDEN", 403)
        if (type(body["key_epoch"]) is not int or body["key_epoch"] < 1
                or not isinstance(body["scope"], str) or body["scope"] not in SCOPES):
            raise AuthRejected("VALIDATION_FAILED", 422)
        canonical_uuid(operation_key)
        epoch = canonical_uuid(body["capture_epoch_id"]) if recording else None
        classroom = canonical_uuid(body["class_session_id"]) if body["class_session_id"] is not None else None
        if recording != (classroom is not None):
            raise AuthRejected("VALIDATION_FAILED", 422)
        if recovery:
            canonical_uuid(body["key_id"])
            canonical_uuid(body["source_device_id"])
            if body["recovery_confirmed"] is not True or body["scope"] == "learning":
                raise AuthRejected("VALIDATION_FAILED", 422)
        purpose = "recoverCache" if recovery else "unlockCache"
        proof = self.auth.bound_proof(context, body, operation_key, purpose, "device", principal.device_id)
        # Only the keyed commitment and proof digest are needed on the runtime connection.
        authorization = dict(body, purpose=purpose, operation_key=operation_key,
                             reauth_hash=proof["reauth_hash"], commitment=proof["commitment"])
        with self.repository.transaction(principal) as tx:
            deadline = None
            allow_create = True
            if recording:
                tx.catalog.readable_class_session(classroom, share=False)
                if not self.recovery_enabled or self.recording_authorizer is None:
                    raise AuthRejected("SERVICE_DISABLED", 503)
                source = canonical_uuid(body["source_device_id"]) if recovery else principal.device_id
                deadline, allow_create = self.recording_authorizer.authorize(tx, principal, classroom, epoch, source)
            grant = self.repository.call(tx.connection, "recover" if recovery else "unlock", principal, authorization)
            expires = datetime.fromisoformat(grant["expires_at"].replace("Z", "+00:00"))
            if recovery:
                row = self.repository.historical(tx.connection, principal.user_id, body["key_id"])
                self._check_release(tx.connection, row, expires, recovery=True)
            else:
                metadata = dict(id=uuid4(), owner_id=principal.user_id, device_id=principal.device_id,
                                purpose=SCOPES[body["scope"]], class_session_id=classroom,
                                capture_epoch_id=epoch, key_version=body["key_epoch"])
                row = self.repository.get_or_create(tx.connection, metadata, self.crypto, allow_create=allow_create)
                if recording and row["destroyed_at"] is not None:
                    raise AuthRejected("GONE", 410)
                if row["revoked_at"] is not None or row["superseded_at"] is not None or row["wrapped_dek"] is None:
                    raise AuthRejected("FORBIDDEN", 403)
            if recording:
                if row["capture_epoch_id"] != epoch or row["device_id"] != source:
                    raise AuthRejected("NOT_FOUND", 404)
                if row["destroy_at"] is not None:
                    deadline = min(deadline or row["destroy_at"], row["destroy_at"])
                if deadline is not None:
                    expires = min(expires, deadline)
            material = self.crypto.unwrap(row)
            if deadline is not None and tx.connection.scalar(sa.text("SELECT clock_timestamp()")) >= deadline:
                raise AuthRejected("GONE", 410)
            self._check_release(tx.connection, row, expires, recovery=recovery)
            response = dict(key_id=str(row["id"]), key_epoch=body["key_epoch"], key_material_b64=material,
                            expires_at=expires.isoformat(), scope=body["scope"],
                            cache_policy_revision=grant["policy_revision"])
            if recording:
                response.update(capture_epoch_id=str(epoch), recording_destroy_at=deadline.isoformat() if deadline else None)
            if recovery:
                response.update(source_device_id=str(row["device_id"]), key_version=row["key_version"])
        # A failed or uncertain commit never releases the key to the caller.
        return AuthReply(response)

    @staticmethod
    def _check_release(connection, row, expires, *, recovery):
        now = connection.scalar(sa.text("SELECT clock_timestamp()"))
        if recovery and (row["destroyed_at"] is not None or row["resolved_at"] is not None
                         or row["wrapped_dek"] is None or now >= row["destroy_at"]):
            raise AuthRejected("GONE", 410)
        if now >= expires:
            raise AuthRejected("REAUTH_REQUIRED", 403)
